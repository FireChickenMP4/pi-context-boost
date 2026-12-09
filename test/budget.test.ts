/**
 * Stage 1 单测：输出预算与截断。
 *
 * 断言分三类：
 * 1) 三档预算（字节、行数、单行宽）各自的触发点与结果文本（字面量写死）；
 * 2) head+tail 中间省略与 tail-only 的切换，含"首尾放不下一整行"的降级；
 * 3) UTF-8 边界安全：多字节字符与 emoji 在任何切分点都不能被切成半个字符。
 */

import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
	applyColumnCap,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatBytes,
	formatElisionMarker,
	renderTruncatedOutput,
	truncateOutput,
} from "../src/budget.ts";

/** 断言字符串里没有孤立 surrogate（半个 emoji）。 */
function assertNoLoneSurrogate(text: string): void {
	const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
	assert.equal(lone.test(text), false, `出现孤立 surrogate: ${JSON.stringify(text)}`);
}

function lines(count: number, prefix = "line"): string {
	return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

test("未超预算时原样返回，不产生提示", () => {
	const input = "a\nb\nc";
	const result = truncateOutput(input, { maxBytes: 1024, maxLines: 10 });
	assert.equal(result.truncated, false);
	assert.equal(result.mode, "none");
	assert.equal(result.body, input);
	assert.equal(result.notice, "");
	assert.equal(result.totalLines, 3);
	assert.equal(renderTruncatedOutput(result), input);
});

test("空文本按未截断处理", () => {
	const result = truncateOutput("", {});
	assert.equal(result.body, "");
	assert.equal(result.truncated, false);
	assert.equal(result.totalLines, 0);
	assert.equal(result.totalBytes, 0);
});

test("末尾换行不算额外一行", () => {
	const result = truncateOutput("a\nb\n", { maxLines: 10 });
	assert.equal(result.totalLines, 2);
	assert.equal(result.truncated, false);
});

test("tail-only 行数截断：保留最后 maxLines 行", () => {
	const input = lines(10);
	const result = truncateOutput(input, { maxLines: 3, maxBytes: 1024 });
	assert.equal(result.truncated, true);
	assert.equal(result.mode, "tail");
	assert.equal(result.totalLines, 10);
	assert.equal(result.body, "line 8\nline 9\nline 10");
	assert.equal(result.elidedLines, 7);
	assert.equal(result.notice, "Showing lines 8-10 of 10");
	assert.deepEqual(result.tailRange, { start: 8, end: 10 });
	assert.equal(renderTruncatedOutput(result), `${result.body}\n\n[Showing lines 8-10 of 10]`);
});

test("tail-only 字节截断：丢掉被切掉首行的残段，不返回半行", () => {
	const input = "0123456789\nabcdefghij\nklmnopqrst";
	// 每个 10 字节行 + 换行，尾部预算刚好只能放下两整行。
	const result = truncateOutput(input, { maxLines: 100, maxBytes: 21 });
	assert.equal(result.truncated, true);
	assert.equal(result.mode, "tail");
	assert.equal(result.body, "abcdefghij\nklmnopqrst");
	assert.equal(result.lastLinePartial, false);
	assert.equal(result.outputBytes, 21);
	assert.equal(result.notice, "Showing lines 2-3 of 3. 21B limit");
});

test("tail-only 单行超预算：保留该行尾段并标记 partial", () => {
	const input = `head\n${"x".repeat(100)}`;
	const result = truncateOutput(input, { maxLines: 100, maxBytes: 20 });
	assert.equal(result.truncated, true);
	assert.equal(result.mode, "tail");
	assert.equal(result.lastLinePartial, true);
	assert.equal(result.outputLines, 1);
	assert.equal(result.body, "x".repeat(20));
	assert.equal(result.elidedLines, 1);
	assert.match(result.notice, /^Showing last 20B of line 2 \(line is 100B\); 1 earlier lines elided$/);
});

test("head+tail 中间省略：首尾各留一段，中间写行数标记", () => {
	const input = lines(100);
	const result = truncateOutput(input, { maxLines: 20, maxBytes: 4096, headBytes: 100 });
	assert.equal(result.truncated, true);
	assert.equal(result.mode, "middle");
	// 标记行占一行，正文行预算 19：头 10 行、尾 9 行。
	assert.deepEqual(result.headRange, { start: 1, end: 10 });
	assert.deepEqual(result.tailRange, { start: 92, end: 100 });
	assert.equal(result.elidedLines, 81);
	assert.equal(result.body.split("\n")[0], "line 1");
	assert.equal(result.body.split("\n")[10], "[…81ln elided…]");
	assert.equal(result.body.split("\n").at(-1), "line 100");
	assert.equal(result.outputLines, 20);
	assert.equal(
		result.notice,
		"Showing lines 1-10 and 92-100 of 100. 81 middle lines (649B) elided",
	);
});

test("headBytes 置 0 退回 tail-only（同一输入的形状切换）", () => {
	const input = lines(100);
	const tailOnly = truncateOutput(input, { maxLines: 20, maxBytes: 4096 });
	const middle = truncateOutput(input, { maxLines: 20, maxBytes: 4096, headBytes: 100 });
	assert.equal(tailOnly.mode, "tail");
	assert.equal(middle.mode, "middle");
	assert.equal(tailOnly.body.split("\n").length, 20);
	assert.equal(middle.body.includes("elided"), true);
});

test("中间省略不足一行时标记写字节数", () => {
	const input = `a\n${"b".repeat(400)}\nc`;
	const result = truncateOutput(input, { maxLines: 3, maxBytes: 120, headBytes: 10 });
	assert.equal(result.mode, "middle");
	assert.equal(result.elidedLines, 1);
	assert.equal(result.elidedBytes, 402);
	assert.equal(result.body, "a\n[…402B elided…]\nc");
	assert.equal(result.notice, "Showing lines 1-1 and 3-3 of 3. 1 middle line (402B) elided");
});

test("首尾都放不下一整行时按字节窗口各取一段", () => {
	const input = `aaa😀bbb\n${"tail".repeat(100)}`;
	const result = truncateOutput(input, { maxLines: 5, maxBytes: 9, headBytes: 5 });
	assert.equal(result.mode, "middle");
	assert.equal(result.body.startsWith("aaa"), true);
	assert.equal(result.body.endsWith("tail"), true);
	assert.match(result.body, /\[…\d+B elided…\]/);
	assert.match(result.notice, /^Showing head and tail bytes of 2 lines\. /);
});

test("headLines 可显式指定，尾段行预算随之变化", () => {
	const input = lines(50);
	const result = truncateOutput(input, { maxLines: 11, maxBytes: 4096, headBytes: 100, headLines: 3 });
	assert.equal(result.mode, "middle");
	assert.deepEqual(result.headRange, { start: 1, end: 3 });
	assert.deepEqual(result.tailRange, { start: 44, end: 50 });
});

test("headLines 超过正文行预算时不撑破 maxLines", () => {
	// 回归：headLines 曾无上限兜底，10 + 标记行 + 1 会得到 12 行 > maxLines 10。
	const result = truncateOutput(lines(50), { maxLines: 10, maxBytes: 4096, headBytes: 100, headLines: 10 });
	assert.equal(result.mode, "middle");
	assert.equal(result.headRange?.end, 8);
	assert.deepEqual(result.tailRange, { start: 50, end: 50 });
	assert.equal(result.outputLines, 10);
	assert.equal(result.outputLines <= 10, true);
	assert.equal(result.body.split("\n").length, 10);
});

test("单行宽上限：超出部分换成省略号且总长不超过上限", () => {
	const line = "y".repeat(200);
	const capped = applyColumnCap(line, 40);
	assert.equal(capped.truncated, true);
	assert.equal(Buffer.byteLength(capped.text, "utf8") <= 40, true);
	assert.equal(capped.text.endsWith("…"), true);

	const result = truncateOutput(`${line}\nshort`, { maxColumns: 40, maxBytes: 1024, maxLines: 10 });
	assert.equal(result.truncated, true);
	assert.equal(result.columnsTruncated, 1);
	assert.equal(result.mode, "none");
	assert.equal(result.notice, "1 lines truncated to 40 bytes");
	assert.equal(result.body.split("\n")[1], "short");
});

test("单行宽上限走多字节密集快路径时仍按字节收口", () => {
	// 30 个字符、90 字节：UTF-16 长度在预算内，字节数超了，必须走精确路径。
	const line = "中".repeat(30);
	const capped = applyColumnCap(line, 60);
	assert.equal(capped.truncated, true);
	assert.equal(Buffer.byteLength(capped.text, "utf8") <= 60, true);
	assert.equal(capped.text.endsWith("…"), true);
	assertNoLoneSurrogate(capped.text);
});

test("单行宽上限与中间省略同时生效时提示并列", () => {
	const input = Array.from({ length: 30 }, (_, i) => `${i}-${"z".repeat(60)}`).join("\n");
	const result = truncateOutput(input, { maxColumns: 20, maxBytes: 200, maxLines: 11, headBytes: 60 });
	assert.equal(result.truncated, true);
	assert.equal(result.columnsTruncated > 0, true);
	assert.match(result.notice, /middle lines .* elided\. \d+ lines truncated to 20 bytes/);
});

test("UTF-8 头部切分不产生半个多字节字符", () => {
	// "😀" 占 4 字节，切在 5 字节处会落在字符内部，必须退到 3 字节边界。
	const input = `aaa😀bbb\n${"tail".repeat(100)}`;
	const result = truncateOutput(input, { maxLines: 5, maxBytes: 9, headBytes: 5 });
	assertNoLoneSurrogate(result.body);
	assert.equal(result.body.startsWith("aaa\n"), true);
	assert.equal(Buffer.byteLength(result.body.split("\n")[0] as string, "utf8") <= 5, true);
	assert.equal(result.body.includes("\uFFFD"), false);
});

test("UTF-8 尾部切分不产生半个多字节字符", () => {
	const input = `${"head".repeat(50)}\n😀😀😀😀`;
	const result = truncateOutput(input, { maxLines: 100, maxBytes: 10 });
	assertNoLoneSurrogate(result.body);
	// 10 字节只放得下 2 个 emoji（8 字节），第三个放不下就整块退让。
	assert.equal(result.body, "😀😀");
});

test("混合多字节文本任意预算下都不产生非法 UTF-8", () => {
	const input = Array.from({ length: 40 }, (_, i) => `序 ${i} ✓ 中文😀`).join("\n");
	for (const maxBytes of [7, 11, 16, 23, 41, 64, 97]) {
		for (const headBytes of [0, 5, 13]) {
			const result = truncateOutput(input, { maxBytes, maxLines: 6, headBytes });
			assertNoLoneSurrogate(result.body);
			assert.equal(result.body.includes("\uFFFD"), false);
			assert.equal(Buffer.from(result.body, "utf8").toString("utf8"), result.body);
		}
	}
});

test("默认预算常量与提示口径", () => {
	const result = truncateOutput(lines(DEFAULT_MAX_LINES + 1), {});
	assert.equal(result.truncated, true);
	assert.equal(result.mode, "tail");
	assert.equal(result.outputLines, DEFAULT_MAX_LINES);
	const big = truncateOutput("a".repeat(DEFAULT_MAX_BYTES + 1), {});
	assert.equal(big.truncated, true);
	assert.equal(big.totalBytes, DEFAULT_MAX_BYTES + 1);
});

test("formatElisionMarker 按省略行数选择行/字节口径", () => {
	assert.equal(formatElisionMarker(2, 999), "[…2ln elided…]");
	assert.equal(formatElisionMarker(1, 2048), "[…2.0KB elided…]");
});

test("formatBytes 三档口径", () => {
	assert.equal(formatBytes(0), "0B");
	assert.equal(formatBytes(1023), "1023B");
	assert.equal(formatBytes(2048), "2.0KB");
	assert.equal(formatBytes(1536 * 1024), "1.5MB");
});

test("非法预算参数按最小合法值收口", () => {
	// maxLines / maxBytes 至少为 1，结果不会为空也不会抛错。
	const result = truncateOutput("a\nb\nc", { maxLines: 0, maxBytes: 0 });
	assert.equal(result.truncated, true);
	assert.equal(result.outputLines, 1);
	assert.equal(result.body.length > 0, true);
	assert.equal(result.outputBytes <= 1, true);
});
