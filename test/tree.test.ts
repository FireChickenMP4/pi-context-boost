/**
 * Stage 1 单测：工作区目录树构建器。
 *
 * 断言分四类：
 * 1) 渲染格式与确定性（同一快照两次构建逐字节相同、时间戳为绝对 UTC）；
 * 2) 过滤规则（噪声目录、根与嵌套 `.gitignore`、`!` 反选、目录尾 `/`）；
 * 3) 三档上限（每目录条目、深度、渲染行数）与对应标记；
 * 4) 异常路径（不可读目录、超时、根不存在、特殊文件）不抛错且可降级。
 */

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
	buildWorkspaceTree,
	DEFAULT_EXCLUDED_DIRS,
	formatStableMtime,
	isIgnored,
	parseGitignore,
} from "../src/tree.ts";

interface FileSpec {
	path: string;
	content?: string;
	/** ISO 时间；省略则用当前时间。 */
	mtime?: string;
	isDir?: boolean;
}

/** 建立临时夹具目录；调用方负责 `rm`。 */
async function makeTree(specs: readonly FileSpec[]): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-tree-"));
	for (const spec of specs) {
		const abs = join(root, spec.path);
		if (spec.isDir) {
			await mkdir(abs, { recursive: true });
		} else {
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, spec.content ?? "", "utf8");
		}
		if (spec.mtime) {
			const stamp = new Date(spec.mtime);
			await utimes(abs, stamp, stamp);
		}
	}
	return root;
}

async function setMtime(root: string, rel: string, iso: string): Promise<void> {
	const stamp = new Date(iso);
	await utimes(join(root, rel), stamp, stamp);
}

test("渲染格式：绝对 UTC 时间戳 + 目录尾斜杠", async (t) => {
	const root = await makeTree([
		{ path: "a.ts", content: "abc", mtime: "2026-01-02T03:04:00Z" },
		{ path: "src/b.ts", content: "abc", mtime: "2026-01-01T00:00:00Z" },
	]);
	await setMtime(root, "src", "2026-01-01T00:00:00Z");
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { maxDepth: 3 });
	assert.equal(tree.timedOut, false);
	assert.equal(
		tree.rendered,
		[
			".",
			"  - a.ts 3B 2026-01-02 03:04",
			"  - src/ 2026-01-01 00:00",
			"    - b.ts 3B 2026-01-01 00:00",
		].join("\n"),
	);
	assert.equal(tree.totalLines, 4);
	assert.equal(tree.entries, 3);
});

test("确定性：同一快照两次构建逐字节相同", async (t) => {
	const root = await makeTree([
		{ path: "z/deep/x.ts", content: "x", mtime: "2026-03-04T05:06:00Z" },
		{ path: "y.ts", content: "yy", mtime: "2026-03-03T05:06:00Z" },
		{ path: "a.md", content: "#", mtime: "2026-03-02T05:06:00Z" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const first = await buildWorkspaceTree(root, { maxDepth: 3 });
	const second = await buildWorkspaceTree(root, { maxDepth: 3 });
	assert.equal(first.rendered, second.rendered);
	assert.equal(first.totalLines, second.totalLines);
	assert.match(first.rendered, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test("排序：mtime 降序，同 mtime 按名称升序", async (t) => {
	const root = await makeTree([
		{ path: "c.ts", content: "", mtime: "2026-01-01T00:00:00Z" },
		{ path: "a.ts", content: "", mtime: "2026-01-01T00:00:00Z" },
		{ path: "b.ts", content: "", mtime: "2026-01-05T00:00:00Z" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, {});
	const names = tree.rendered
		.split("\n")
		.slice(1)
		.map((line) => line.replace(/^\s+- /, "").split(" ")[0]);
	assert.deepEqual(names, ["b.ts", "a.ts", "c.ts"]);
});

test("噪声目录整棵子树被剪枝", async (t) => {
	const specs: FileSpec[] = [{ path: "keep.ts", content: "", mtime: "2026-01-01T00:00:00Z" }];
	for (const dir of DEFAULT_EXCLUDED_DIRS) {
		specs.push({ path: `${dir}/noise.ts`, content: "", mtime: "2026-01-01T00:00:00Z" });
	}
	const root = await makeTree(specs);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, {});
	for (const dir of DEFAULT_EXCLUDED_DIRS) {
		assert.equal(tree.rendered.includes(`${dir}/`), false, `${dir} 不应出现`);
	}
	assert.equal(tree.rendered.includes("keep.ts"), true);
});

test("根 .gitignore：basename 通配、! 反选、目录尾 /、锚定路径", async (t) => {
	const root = await makeTree([
		{ path: ".gitignore", content: "*.log\n!keep.log\nbuild/\n/anchored\n" },
		{ path: "a.log", content: "" },
		{ path: "keep.log", content: "" },
		{ path: "nested/deep.log", content: "" },
		{ path: "build/out.txt", content: "" },
		{ path: "anchored/inside.txt", content: "" },
		{ path: "keep.ts", content: "" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { maxDepth: 4 });
	assert.equal(tree.rendered.includes("a.log"), false);
	assert.equal(tree.rendered.includes("deep.log"), false);
	assert.equal(tree.rendered.includes("keep.log"), true);
	assert.equal(tree.rendered.includes("build/"), false);
	assert.equal(tree.rendered.includes("anchored/"), false);
	assert.equal(tree.rendered.includes("keep.ts"), true);
});

test("嵌套 .gitignore：规则以所在目录为基准，深层覆盖浅层", async (t) => {
	const root = await makeTree([
		{ path: ".gitignore", content: "*.log\n" },
		{ path: "sub/.gitignore", content: "!only.log\ngen/\n" },
		{ path: "sub/only.log", content: "" },
		{ path: "sub/deep/only.log", content: "" },
		{ path: "sub/gen/skip.txt", content: "" },
		{ path: "sub/deep/gen/skip.txt", content: "" },
		{ path: "sub/notes.log", content: "" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { maxDepth: 5 });
	const lines = tree.rendered.split("\n");
	// 渲染只输出缩进后的裸文件名，不含相对路径；所以按条目名命中次数断言，
	// 用 "sub/xxx" 这种路径做 include/endsWith 会永远为 false（假绿）。
	const hits = (name: string) => lines.filter((line) => line.includes(name)).length;
	assert.equal(hits("only.log"), 2, "sub 的非锚定 !only.log 同时反选了同层与深层的同名文件");
	assert.equal(hits("notes.log"), 0, "上层 *.log 对子目录同样生效");
	assert.equal(hits("gen/"), 0, "非锚定目录规则在任意层级生效");
	assert.equal(hits("skip.txt"), 0);
});

test("isIgnored：锚定、目录限定与最后命中获胜", () => {
	const rootRules = parseGitignore("*.log\n!keep.log\nbuild/\n/sub/only.txt\n");

	assert.equal(isIgnored("a.log", false, rootRules), true);
	assert.equal(isIgnored("nested/a.log", false, rootRules), true);
	assert.equal(isIgnored("keep.log", false, rootRules), false);
	assert.equal(isIgnored("build", true, rootRules), true);
	assert.equal(isIgnored("build", false, rootRules), false, "目录限定不作用于文件");
	assert.equal(isIgnored("sub/only.txt", false, rootRules), true);
	assert.equal(isIgnored("sub/deep/only.txt", false, rootRules), false, "锚定路径只命中一层");

	const nested = parseGitignore("/x.log", "inner");
	assert.equal(isIgnored("inner/x.log", false, nested), true);
	assert.equal(isIgnored("inner/deep/x.log", false, nested), false);
	assert.equal(isIgnored("outer/x.log", false, nested), false, "规则不外溢到兄弟目录");
});

test("glob 通配：** 跨层、? 单字符、目录尾 / 与前缀锚定", () => {
	const rules = parseGitignore("src/**/*.ts\n**/temp/\nfile?.md\nlogs/**\n");

	assert.equal(isIgnored("src/a.ts", false, rules), true);
	assert.equal(isIgnored("src/x/y/a.ts", false, rules), true);
	assert.equal(isIgnored("lib/a.ts", false, rules), false);

	assert.equal(isIgnored("temp", true, rules), true);
	assert.equal(isIgnored("a/b/temp", true, rules), true);
	assert.equal(isIgnored("a/b/temp", false, rules), false);

	assert.equal(isIgnored("file1.md", false, rules), true);
	assert.equal(isIgnored("file10.md", false, rules), false);
	assert.equal(isIgnored("x/file1.md", false, rules), true);

	assert.equal(isIgnored("logs/a/b.txt", false, rules), true);
	assert.equal(isIgnored("logs", true, rules), false, "尾随 ** 不匹配目录自身");
});

test("每目录上限：newest limit-1 + … N more + 最旧一项", async (t) => {
	const specs: FileSpec[] = [];
	for (let i = 1; i <= 5; i++) {
		specs.push({ path: `f${i}.ts`, content: "", mtime: `2026-02-0${i}T00:00:00Z` });
	}
	const root = await makeTree(specs);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { perDirLimit: 3, lineCap: null });
	const names = tree.rendered.split("\n").slice(1);
	assert.deepEqual(names.map((line) => line.replace(/^\s+- /, "").split(" ")[0]), [
		"f5.ts",
		"f4.ts",
		"…",
		"f1.ts",
	]);
	assert.equal(names[2], "  - … 2 more");
	assert.equal(tree.truncated, true);
	assert.equal(tree.entries, 3);
});

test("行数上限：从最深最靠后的行开始删，浅层结构保留", async (t) => {
	const root = await makeTree([
		{ path: "alpha/a1.ts", content: "" },
		{ path: "alpha/a2.ts", content: "" },
		{ path: "alpha/a3.ts", content: "" },
		{ path: "beta/b1.ts", content: "" },
		{ path: "beta/b2.ts", content: "" },
		{ path: "beta/b3.ts", content: "" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { lineCap: 5, perDirLimit: null, maxDepth: 3 });
	const lines = tree.rendered.split("\n");
	assert.equal(lines.length, 5);
	assert.equal(tree.totalLines, 5);
	assert.equal(lines[0], ".");
	assert.equal(lines[1].includes("alpha/") || lines[1].includes("beta/"), true);
	assert.equal(lines[lines.length - 1], "[…5ln elided…]");
	assert.equal(tree.truncated, true);
});

test("深度上限：超过 maxDepth 的层级不展开", async (t) => {
	const root = await makeTree([
		{ path: "l1/l2/l3/l4/deep.ts", content: "" },
		{ path: "l1/l2/mid.ts", content: "" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const shallow = await buildWorkspaceTree(root, { maxDepth: 1 });
	assert.equal(shallow.rendered.includes("l1/"), true);
	assert.equal(shallow.rendered.includes("l2/"), false);

	const deep = await buildWorkspaceTree(root, { maxDepth: 4 });
	assert.equal(deep.rendered.includes("l4/"), true);
});

test("maxEntries 安全阀：达到上限即停止并标记 truncated", async (t) => {
	const specs: FileSpec[] = [];
	for (let i = 1; i <= 8; i++) specs.push({ path: `f${i}.ts`, content: "" });
	const root = await makeTree(specs);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { maxEntries: 3, perDirLimit: null, lineCap: null });
	assert.equal(tree.entries, 3);
	assert.equal(tree.truncated, true);
});

test("不可读目录标 [unreadable]，其余部分照常渲染", async (t) => {
	const root = await makeTree([
		{ path: "open/file.ts", content: "" },
		{ path: "locked/secret.ts", content: "" },
	]);
	// 先恢复权限再删除：0o000 的目录删不掉里面的内容。
	t.after(async () => {
		await chmod(join(root, "locked"), 0o755).catch(() => {});
		await rm(root, { recursive: true, force: true });
	});
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		t.skip("root 无视目录权限，跳过不可读用例");
		return;
	}
	await chmod(join(root, "locked"), 0o000);

	const tree = await buildWorkspaceTree(root, {});
	assert.equal(tree.unreadable, 1);
	assert.match(tree.rendered, /- locked\/ \[unreadable\]/);
	assert.equal(tree.rendered.includes("open/"), true);
});

test("超时降级为空树，不抛错", async (t) => {
	const root = await makeTree([{ path: "a/b/c.ts", content: "" }]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const tree = await buildWorkspaceTree(root, { timeoutMs: 0 });
	assert.equal(tree.rendered, "");
	assert.equal(tree.totalLines, 0);
	assert.equal(tree.timedOut, true);
});

test("根目录不存在时降级为空树，不抛错", async () => {
	const tree = await buildWorkspaceTree(join(tmpdir(), "pi-tree-definitely-missing-dir"), {});
	assert.equal(tree.rendered, "");
	assert.equal(tree.timedOut, false);
	assert.equal(tree.entries, 0);
});

test("特殊文件（FIFO）被跳过，普通文件不受影响", async (t) => {
	const root = await makeTree([{ path: "normal.ts", content: "" }]);
	t.after(() => rm(root, { recursive: true, force: true }));
	const fifo = spawnSync("mkfifo", [join(root, "pipe.fifo")]);
	if (fifo.status !== 0) {
		t.skip("mkfifo 不可用，跳过特殊文件用例");
		return;
	}

	const tree = await buildWorkspaceTree(root, {});
	assert.equal(tree.rendered.includes("pipe.fifo"), false);
	assert.equal(tree.rendered.includes("normal.ts"), true);
});

test("includeHidden 关闭时不列出点文件", async (t) => {
	const root = await makeTree([
		{ path: ".hidden/x.ts", content: "" },
		{ path: ".env", content: "" },
		{ path: "visible.ts", content: "" },
	]);
	t.after(() => rm(root, { recursive: true, force: true }));

	const hidden = await buildWorkspaceTree(root, { includeHidden: true });
	assert.equal(hidden.rendered.includes(".env"), true);

	const plain = await buildWorkspaceTree(root, { includeHidden: false });
	assert.equal(plain.rendered.includes(".env"), false);
	assert.equal(plain.rendered.includes("visible.ts"), true);
});

test("符号链接按条目列出但不递归", async (t) => {
	const root = await makeTree([{ path: "real/file.ts", content: "" }]);
	t.after(() => rm(root, { recursive: true, force: true }));
	const link = spawnSync("ln", ["-s", join(root, "real"), join(root, "alias")]);
	if (link.status !== 0) {
		t.skip("ln 不可用，跳过符号链接用例");
		return;
	}

	const tree = await buildWorkspaceTree(root, {});
	assert.equal(tree.rendered.includes("alias"), true);
	// 不跟随链接，所以链接下不会重复出现 file.ts。
	assert.equal(tree.rendered.split("file.ts").length - 1, 1);
});

test("悬空符号链接按条目列出且不递归", async (t) => {
	const root = await makeTree([{ path: "real.ts", content: "" }]);
	t.after(() => rm(root, { recursive: true, force: true }));
	const link = spawnSync("ln", ["-s", join(root, "missing-target"), join(root, "dangling")]);
	if (link.status !== 0) {
		t.skip("ln 不可用，跳过悬空链接用例");
		return;
	}

	const tree = await buildWorkspaceTree(root, {});
	// lstat 不跟随链接，所以悬空链接仍是一个可见条目，只是不会展开。
	assert.equal(tree.rendered.includes("dangling"), true);
	assert.equal(tree.rendered.includes("real.ts"), true);
});

test("formatStableMtime 与空时间戳", () => {
	assert.equal(formatStableMtime(Date.parse("2026-07-08T09:10:11Z")), "2026-07-08 09:10");
	assert.equal(formatStableMtime(0), "");
});
