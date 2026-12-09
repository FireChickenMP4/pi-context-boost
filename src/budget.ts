/**
 * 工具输出预算与截断内核。
 *
 * 设计取舍：
 * - 预算三档独立生效（字节、行数、单行宽），任一触发都算截断；
 * - `headBytes > 0` 时走 head + tail 中间省略，让长构建/长日志的命令回显和
 *   最终报错同时留在内联视图里；`headBytes === 0` 退回 tail-only（pi 内置行为）；
 * - 所有字节切分都在 UTF-8 字符边界上收口，绝不产出半个多字节字符或孤立 surrogate；
 * - 行切分只保留完整行，唯一例外是"最后一行自身就超预算"的 tail-only 场景，
 *   此时保留它的尾部字节并置 `lastLinePartial`，与内置 `bash` 的行为一致。
 */

export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 3000;

/** 截断形状：none = 未截断，tail = 只保留尾部，middle = 首尾各留一段。 */
export type TruncationMode = "none" | "tail" | "middle";

export interface OutputBudgetOptions {
	/** 内联正文总字节预算。默认 50KB。 */
	maxBytes?: number;
	/** 内联正文总行数预算。默认 3000。 */
	maxLines?: number;
	/** 单行宽上限（字节，含省略号）；0 表示不限制。默认 0。 */
	maxColumns?: number;
	/** 头部保留字节数；0 表示 tail-only。默认 0。 */
	headBytes?: number;
	/** 头部保留行数；缺省为总行数预算（扣除标记行）的一半。 */
	headLines?: number;
}

export interface LineRange {
	start: number;
	end: number;
}

export interface TruncationResult {
	/** 正文，不含截断提示。 */
	body: string;
	/** 截断提示文本（不含外层方括号），未截断时为空串。 */
	notice: string;
	truncated: boolean;
	mode: TruncationMode;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	/** 被省略的行数。 */
	elidedLines: number;
	/** 被省略的字节数。 */
	elidedBytes: number;
	/** middle 模式下保留的首段行区间。 */
	headRange?: LineRange;
	/** middle / tail 模式下保留的尾段行区间。 */
	tailRange?: LineRange;
	/** tail-only 字节受限时，保留下来的尾段是单行的一部分。 */
	lastLinePartial: boolean;
	/** 被单行宽上限切掉的行数。 */
	columnsTruncated: number;
}

const ELLIPSIS = "…";

/** 把字节数格式化成人类可读大小。 */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/**
 * 取字符串的前 `maxBytes` 字节，退回到 UTF-8 字符边界。
 * 快路径避免为未截断的大字符串分配 Buffer：UTF-16 长度不可能超过其 UTF-8 字节数。
 */
function sliceHeadBytes(text: string, maxBytes: number): { text: string; bytes: number } {
	if (maxBytes <= 0) return { text: "", bytes: 0 };
	if (text.length <= maxBytes) {
		const bytes = byteLength(text);
		if (bytes <= maxBytes) return { text, bytes };
	}
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, bytes: buf.length };
	let end = maxBytes;
	// 0b10xxxxxx 是 UTF-8 续字节，退到它前面的引导字节。
	while (end > 0 && ((buf[end] as number) & 0xc0) === 0x80) end--;
	const slice = buf.subarray(0, end);
	return { text: slice.toString("utf8"), bytes: slice.length };
}

/** 取字符串的后 `maxBytes` 字节，前进到 UTF-8 字符边界。 */
function sliceTailBytes(text: string, maxBytes: number): { text: string; bytes: number } {
	if (maxBytes <= 0) return { text: "", bytes: 0 };
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, bytes: buf.length };
	let start = buf.length - maxBytes;
	while (start < buf.length && ((buf[start] as number) & 0xc0) === 0x80) start++;
	const slice = buf.subarray(start);
	return { text: slice.toString("utf8"), bytes: slice.length };
}

/**
 * 截断单行到 `maxColumns` 字节，超出部分换成省略号。
 * 省略号本身也计入预算，保证结果不会比上限更长。
 */
export function applyColumnCap(line: string, maxColumns: number): { text: string; truncated: boolean } {
	if (maxColumns <= 0) return { text: line, truncated: false };
	const total = byteLength(line);
	if (total <= maxColumns) return { text: line, truncated: false };
	const markerBytes = byteLength(ELLIPSIS);
	const budget = Math.max(0, maxColumns - markerBytes);
	const head = sliceHeadBytes(line, budget);
	return { text: head.text + ELLIPSIS, truncated: true };
}

/**
 * 按行预算在 UTF-8 字节预算内取开头若干完整行。
 * 首行自身超预算时返回 0 行，由调用方降级。
 */
function takeHeadLines(
	lines: readonly string[],
	maxLines: number,
	maxBytes: number,
): { text: string; lines: number; bytes: number } {
	const picked: string[] = [];
	let bytes = 0;
	for (let i = 0; i < lines.length && i < maxLines; i++) {
		const lineBytes = byteLength(lines[i] as string) + (i > 0 ? 1 : 0);
		if (bytes + lineBytes > maxBytes) break;
		picked.push(lines[i] as string);
		bytes += lineBytes;
	}
	return { text: picked.join("\n"), lines: picked.length, bytes };
}

/**
 * 按行预算在 UTF-8 字节预算内取结尾若干完整行。
 * 末行自身超预算时返回 0 行，由调用方降级。
 */
function takeTailLines(
	lines: readonly string[],
	maxLines: number,
	maxBytes: number,
): { text: string; lines: number; bytes: number } {
	const picked: string[] = [];
	let bytes = 0;
	for (let i = lines.length - 1; i >= 0 && picked.length < maxLines; i--) {
		const lineBytes = byteLength(lines[i] as string) + (picked.length > 0 ? 1 : 0);
		if (bytes + lineBytes > maxBytes) break;
		picked.push(lines[i] as string);
		bytes += lineBytes;
	}
	picked.reverse();
	return { text: picked.join("\n"), lines: picked.length, bytes };
}

/** 按 "\n" 切行；末尾换行不算额外一行。 */
function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.split("\n");
	if (text.endsWith("\n")) lines.pop();
	return lines;
}

function clampOption(value: number | undefined, fallback: number, minimum: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.max(minimum, Math.floor(value));
}

/** 截断提示的中间省略标记：整行被省略时写行数，单行/不足一行时写字节数。 */
export function formatElisionMarker(elidedLines: number, elidedBytes: number): string {
	if (elidedLines <= 1) return `[${ELLIPSIS}${formatBytes(elidedBytes)} elided${ELLIPSIS}]`;
	return `[${ELLIPSIS}${elidedLines}ln elided${ELLIPSIS}]`;
}

function buildNotice(parts: readonly string[]): string {
	return parts.filter((part) => part.length > 0).join(". ");
}

/** 统计字节区间 `[from, to)` 内新增的行数；首尾残行不计。0x0A 不会出现在多字节序列内部。 */
function countElidedLines(text: string, from: number, to: number): number {
	if (to <= from) return 0;
	const buf = Buffer.from(text, "utf8");
	let newlines = 0;
	for (let i = from; i < to; i++) {
		if (buf[i] === 0x0a) newlines++;
	}
	return Math.max(0, newlines - 1);
}

/**
 * 按预算截断工具输出。
 *
 * 中间省略要求首尾两侧都至少放得下一整行；任一侧放不下（典型是压缩成一行的大文件）
 * 就降级为 tail-only，宁可只给尾部，也不返回半行。
 */
export function truncateOutput(text: string, options: OutputBudgetOptions = {}): TruncationResult {
	const maxBytes = clampOption(options.maxBytes, DEFAULT_MAX_BYTES, 1);
	const maxLines = clampOption(options.maxLines, DEFAULT_MAX_LINES, 1);
	const maxColumns = clampOption(options.maxColumns, 0, 0);
	const headBudgetRaw = clampOption(options.headBytes, 0, 0);

	let lines = splitLines(text);
	let columnsTruncated = 0;
	if (maxColumns > 0) {
		lines = lines.map((line) => {
			const capped = applyColumnCap(line, maxColumns);
			if (capped.truncated) columnsTruncated++;
			return capped.text;
		});
	}

	const totalLines = lines.length;
	const cappedText = lines.join("\n");
	const totalBytes = byteLength(cappedText);
	const lineOverflow = totalLines > maxLines;
	const byteOverflow = totalBytes > maxBytes;

	if (!lineOverflow && !byteOverflow) {
		const notice = buildNotice([
			columnsTruncated > 0 ? `${columnsTruncated} lines truncated to ${maxColumns} bytes` : "",
		]);
		return {
			body: cappedText,
			notice,
			truncated: columnsTruncated > 0,
			mode: "none",
			totalLines,
			totalBytes,
			outputLines: totalLines,
			outputBytes: totalBytes,
			elidedLines: 0,
			elidedBytes: 0,
			lastLinePartial: false,
			columnsTruncated,
		};
	}

	const columnNotice =
		columnsTruncated > 0 ? `${columnsTruncated} lines truncated to ${maxColumns} bytes` : "";

	if (headBudgetRaw > 0 && maxLines >= 3 && totalLines > 1 && maxBytes > 1) {
		// 标记行占一行，正文行预算按 maxLines - 1 分配。
		const contentLines = Math.max(2, maxLines - 1);
		// headLines 可能由外部传入且超过正文预算：留一行给尾段，否则 total 行数会超过 maxLines。
		const headLineBudget = Math.min(
			clampOption(options.headLines, Math.ceil(contentLines / 2), 1),
			contentLines - 1,
		);
		const tailLineBudget = Math.max(1, contentLines - headLineBudget);
		const headBudget = Math.min(headBudgetRaw, maxBytes - 1);
		const tailBudget = maxBytes - headBudget;

		const head = takeHeadLines(lines, headLineBudget, headBudget);
		const tail = takeTailLines(lines, tailLineBudget, tailBudget);
		const lineSplit = head.lines > 0 && tail.lines > 0 && head.lines + tail.lines < totalLines;
		if (lineSplit) {
			const elidedLines = totalLines - head.lines - tail.lines;
			const elidedBytes = totalBytes - head.bytes - tail.bytes;
			const marker = formatElisionMarker(elidedLines, elidedBytes);
			const body = `${head.text}\n${marker}\n${tail.text}`;
			const tailRange = { start: totalLines - tail.lines + 1, end: totalLines };
			const notice = buildNotice([
				`Showing lines 1-${head.lines} and ${tailRange.start}-${tailRange.end} of ${totalLines}`,
				`${elidedLines} middle line${elidedLines === 1 ? "" : "s"} (${formatBytes(elidedBytes)}) elided`,
				columnNotice,
			]);
			return {
				body,
				notice,
				truncated: true,
				mode: "middle",
				totalLines,
				totalBytes,
				outputLines: head.lines + 1 + tail.lines,
				outputBytes: byteLength(body),
				elidedLines,
				elidedBytes,
				headRange: { start: 1, end: head.lines },
				tailRange,
				lastLinePartial: false,
				columnsTruncated,
			};
		}
		{
			// 行切分不成立（任一侧放不下一整行，或所有行都放得下只是字节超了）：
			// 按字节窗口各取一段，保证头部不丢。
			const headWindow = sliceHeadBytes(cappedText, headBudget);
			const tailWindow = sliceTailBytes(cappedText, tailBudget);
			const elidedBytes = totalBytes - headWindow.bytes - tailWindow.bytes;
			if (headWindow.text.length > 0 && tailWindow.text.length > 0 && elidedBytes > 0) {
				const marker = formatElisionMarker(1, elidedBytes);
				const body = `${headWindow.text}\n${marker}\n${tailWindow.text}`;
				// 省略区首尾各有一行是残行，只统计完全落在区内的行。
				const elidedLines = countElidedLines(cappedText, headWindow.bytes, totalBytes - tailWindow.bytes);
				const notice = buildNotice([
					`Showing head and tail bytes of ${totalLines} lines`,
					`${formatBytes(elidedBytes)} elided`,
					columnNotice,
				]);
				return {
					body,
					notice,
					truncated: true,
					mode: "middle",
					totalLines,
					totalBytes,
					outputLines: body.split("\n").length,
					outputBytes: byteLength(body),
					elidedLines,
					elidedBytes,
					lastLinePartial: false,
					columnsTruncated,
				};
			}
		}
	}

	return tailOnly(lines, {
		maxBytes,
		maxLines,
		totalBytes,
		columnNotice,
		columnsTruncated,
	});
}

/** tail-only 截断（pi 内置语义）：按行数取尾段，再按字节收口。 */
function tailOnly(
	lines: readonly string[],
	input: {
		maxBytes: number;
		maxLines: number;
		totalBytes: number;
		columnNotice: string;
		columnsTruncated: number;
	},
): TruncationResult {
	const { maxBytes, maxLines, totalBytes, columnNotice, columnsTruncated } = input;
	const totalLines = lines.length;
	const lineHit = totalLines > maxLines;
	const tail = takeTailLines(lines, maxLines, maxBytes);
	let body = tail.text;
	let outputBytes = tail.bytes;
	let elidedLines = totalLines - tail.lines;
	let lastLinePartial = false;

	// 取不满行数预算说明是字节预算先触顶；否则行数预算触顶。
	const truncatedBy: "lines" | "bytes" | null =
		tail.lines < maxLines ? "bytes" : lineHit ? "lines" : null;

	if (tail.lines === 0 && totalLines > 0) {
		// 最后一行自身就超预算：只保留它的尾部字节。
		const sliced = sliceTailBytes(lines[totalLines - 1] as string, maxBytes);
		body = sliced.text;
		outputBytes = sliced.bytes;
		elidedLines = totalLines - 1;
		lastLinePartial = true;
	}

	const truncated = elidedLines > 0 || lastLinePartial || columnsTruncated > 0;
	const elidedBytes = Math.max(0, totalBytes - outputBytes);
	const tailRange = { start: totalLines - Math.max(0, tail.lines) + 1, end: totalLines };
	const rangeText = tail.lines > 0 ? `Showing lines ${tailRange.start}-${totalLines} of ${totalLines}` : "";

	const notice = buildNotice([
		lastLinePartial
			? `Showing last ${formatBytes(outputBytes)} of line ${totalLines} (line is ${formatBytes(byteLength(lines[totalLines - 1] as string))}); ${elidedLines} earlier lines elided`
			: rangeText,
		!lastLinePartial && truncatedBy === "bytes" ? `${formatBytes(maxBytes)} limit` : "",
		columnNotice,
	]);

	return {
		body,
		notice,
		truncated,
		mode: truncated && (elidedLines > 0 || lastLinePartial) ? "tail" : "none",
		totalLines,
		totalBytes,
		outputLines: lastLinePartial ? 1 : tail.lines,
		outputBytes,
		elidedLines,
		elidedBytes,
		...(lastLinePartial ? {} : { tailRange }),
		lastLinePartial,
		columnsTruncated,
	};
}

/** 把正文与提示拼成最终写进 transcript 的文本。 */
export function renderTruncatedOutput(result: TruncationResult): string {
	return result.notice ? `${result.body}\n\n[${result.notice}]` : result.body;
}
