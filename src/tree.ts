/**
 * 工作区目录树构建器（纯 Node.js，无原生依赖）。
 *
 * 关键取舍：
 * - 排序与时间戳都必须稳定：同一快照多次构建要产出逐字节相同的文本，否则每次
 *   run 的 sections patch 都会变，把 prompt cache 之后的整段内容全部作废；
 *   所以渲染用绝对 UTC `YYYY-MM-DD HH:MM`，排序用 code unit 比较而不是 localeCompare。
 * - 目录限额保留 newest `limit - 1` + `… N more` 标记 + 最旧一项：既不丢最新改动，
 *   也不至于让"最旧的那个"完全消失。
 * - 行数限额从最深、最靠后的行开始删，浅层结构始终留着；删除量以
 *   `[…Nln elided…]` 写在末尾。
 * - 一切异常（根目录不可读、超时、遍历失败）都降级为空树而不抛错：注入点不能因为
 *   目录树失败而中断一次 agent run。
 */

import type { Dirent } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { formatBytes } from "./budget.ts";

/** 扫描时默认剪枝的目录名：依赖、VCS、构建产物与缓存。 */
export const DEFAULT_EXCLUDED_DIRS: readonly string[] = [
	"node_modules",
	".git",
	".next",
	"dist",
	"build",
	"target",
	".venv",
	".cache",
	".turbo",
	".parcel-cache",
	"coverage",
];

const ELLIPSIS = "…";

export interface TreeOptions {
	/** 目录深度上限，根为 0。默认 3。 */
	maxDepth?: number;
	/** 每目录子项上限；null 表示不限制。默认 12。 */
	perDirLimit?: number | null;
	/** 渲染行数上限；null 表示不限制。默认 120。 */
	lineCap?: number | null;
	/** 采集条目总数上限（安全阀，防止巨大仓库把扫描拖垮）。默认 10000。 */
	maxEntries?: number;
	/** 扫描超时；超时降级为空树。默认 5000ms。 */
	timeoutMs?: number;
	/** 剪枝的目录名，命中即整棵子树跳过。默认 {@link DEFAULT_EXCLUDED_DIRS}。 */
	excludedDirs?: readonly string[];
	/** 是否列出点文件与点目录。默认 true（`.git` 仍被默认剪枝）。 */
	includeHidden?: boolean;
}

export interface DirectoryTree {
	root: string;
	/** 渲染结果；降级时为空串。 */
	rendered: string;
	truncated: boolean;
	totalLines: number;
	/** 实际纳入的条目数（不含根，含被行数限额删掉的那些之前的所有保留项）。 */
	entries: number;
	/** 读取失败的子目录数。 */
	unreadable: number;
	timedOut: boolean;
}

/** 一条 `.gitignore` 规则。 */
export interface GitignoreRule {
	/** 规则所在目录相对根的 posix 路径；根目录为 ""。 */
	base: string;
	/** 去掉 `!` 与前导 `/` 后的模式。 */
	pattern: string;
	negated: boolean;
	/** 以 `/` 结尾的规则只匹配目录。 */
	dirOnly: boolean;
	/** 含 `/` 或带前导 `/` 的模式锚定在 base 目录，否则匹配任意层级的同名项。 */
	anchored: boolean;
	regex: RegExp;
}

/** 把 glob 片段转成正则：`**` 跨层、`*` 不跨层、`?` 单字符。 */
function globToRegExp(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i] as string;
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				const atSegmentStart = i === 0 || pattern[i - 1] === "/";
				if (atSegmentStart && pattern[i + 2] === "/") {
					// "**/" 匹配零到多级目录。
					out += "(?:.*/)?";
					i += 2;
					continue;
				}
				out += ".*";
				i += 1;
				continue;
			}
			out += "[^/]*";
			continue;
		}
		if (ch === "?") {
			out += "[^/]";
			continue;
		}
		out += "\\^$.|+()[]{}".includes(ch) ? `\\${ch}` : ch;
	}
	return new RegExp(`^${out}$`);
}

/** 解析一份 `.gitignore` 内容。`base` 为规则所在目录的相对路径。 */
export function parseGitignore(content: string, base = ""): GitignoreRule[] {
	const rules: GitignoreRule[] = [];
	for (const rawLine of content.split("\n")) {
		const line = rawLine.replace(/\r$/, "");
		// 空行与注释不是规则；`\#` 这类转义写法暂不支持，按 git 的常见用法处理。
		if (line.trim().length === 0 || line.startsWith("#")) continue;
		const negated = line.startsWith("!");
		let pattern = negated ? line.slice(1) : line;
		if (pattern.length === 0) continue;
		const dirOnly = pattern.endsWith("/");
		if (dirOnly) pattern = pattern.slice(0, -1);
		let anchored = pattern.includes("/");
		if (pattern.startsWith("/")) {
			pattern = pattern.slice(1);
			anchored = true;
		}
		if (pattern.length === 0) continue;
		rules.push({
			base: base.replace(/\/$/, ""),
			pattern,
			negated,
			dirOnly,
			anchored,
			regex: globToRegExp(pattern),
		});
	}
	return rules;
}

function relativeToBase(relPath: string, base: string): string | undefined {
	if (base === "") return relPath;
	const prefix = `${base}/`;
	return relPath.startsWith(prefix) ? relPath.slice(prefix.length) : undefined;
}

/**
 * 判断相对路径是否被忽略：按规则顺序求值，最后命中的规则获胜，
 * 因此更深目录的 `.gitignore` 天然覆盖上层规则。
 */
export function isIgnored(relPath: string, isDir: boolean, rules: readonly GitignoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		const sub = relativeToBase(relPath, rule.base);
		if (sub === undefined || sub.length === 0) continue;
		const target = rule.anchored ? sub : basename(sub);
		if (rule.regex.test(target)) ignored = !rule.negated;
	}
	return ignored;
}

/** 确定性 UTC 时间戳（`YYYY-MM-DD HH:MM`）；缺失时间返回空串。 */
export function formatStableMtime(mtimeMs: number): string {
	if (!mtimeMs) return "";
	return new Date(mtimeMs).toISOString().slice(0, 16).replace("T", " ");
}

interface TreeNode {
	name: string;
	relPath: string;
	isDir: boolean;
	mtimeMs: number;
	size: number;
	depth: number;
	unreadable: boolean;
	children: TreeNode[];
	/** 该目录下因限额未渲染的子项数；挂在目录节点自己身上。 */
	droppedCount: number;
}

interface RenderedLine {
	text: string;
	depth: number;
	isRoot: boolean;
}

interface ScanContext {
	/** 已纳入保留集合的条目数。 */
	entries: number;
	/** 已读取的条目数，用于 maxEntries 安全阀。 */
	seen: number;
	maxEntries: number;
	unreadable: number;
	deadline: number;
	truncated: boolean;
	timedOut: boolean;
	includeHidden: boolean;
	excluded: Set<string>;
}

interface ScanResult {
	children: TreeNode[];
	/** 本层因限额未渲染的子项数。 */
	droppedCount: number;
}

function emptyTree(root: string): DirectoryTree {
	return { root, rendered: "", truncated: false, totalLines: 0, entries: 0, unreadable: 0, timedOut: false };
}

/** 超时用 `>=`，让 `timeoutMs: 0` 也能立刻生效。 */
function expired(ctx: ScanContext): boolean {
	if (Date.now() < ctx.deadline) return false;
	ctx.timedOut = true;
	return true;
}

/** `Dirent` 与 `Stats` 都提供这四个判定，用结构类型避免两次不同的调用形式。 */
interface SpecialProbe {
	isSocket(): boolean;
	isFIFO(): boolean;
	isCharacterDevice(): boolean;
	isBlockDevice(): boolean;
}

function isSpecial(entry: SpecialProbe): boolean {
	return entry.isSocket() || entry.isFIFO() || entry.isCharacterDevice() || entry.isBlockDevice();
}

function byRecency(a: TreeNode, b: TreeNode): number {
	if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
	// code unit 比较：不受 locale 影响，跨机器结果一致。
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

async function readIgnoreRules(dirPath: string, relDir: string, inherited: readonly GitignoreRule[]) {
	let content: string;
	try {
		content = await readFile(join(dirPath, ".gitignore"), "utf8");
	} catch {
		return inherited as GitignoreRule[];
	}
	return [...inherited, ...parseGitignore(content, relDir)];
}

/**
 * 扫描一个目录，返回它下面要渲染的子节点。
 * `childDepth` 是这些子节点的深度（根的子节点为 1）。
 * 返回 `undefined` 表示该目录不可读，由调用方把父节点标成 `[unreadable]`。
 */
async function scanDirectory(
	dirPath: string,
	relDir: string,
	childDepth: number,
	inherited: readonly GitignoreRule[],
	ctx: ScanContext,
	maxDepth: number,
	perDirLimit: number | null,
): Promise<ScanResult | undefined> {
	if (expired(ctx)) return { children: [], droppedCount: 0 };

	const rules = await readIgnoreRules(dirPath, relDir, inherited);
	let dirents: Dirent[];
	try {
		dirents = await readdir(dirPath, { withFileTypes: true });
	} catch {
		return undefined;
	}

	const nodes: TreeNode[] = [];
	for (const dirent of dirents) {
		if (ctx.timedOut) break;
		if (ctx.seen >= ctx.maxEntries) {
			ctx.truncated = true;
			break;
		}
		const name = dirent.name;
		const isDirEntry = dirent.isDirectory();
		if (isDirEntry && ctx.excluded.has(name)) continue;
		if (!ctx.includeHidden && name.startsWith(".")) continue;
		if (isSpecial(dirent)) continue;
		const relPath = relDir === "" ? name : `${relDir}/${name}`;
		if (isIgnored(relPath, isDirEntry, rules)) continue;

		// lstat 不跟随符号链接：链接本身作为条目列出，且永不递归，避免形成环。
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(join(dirPath, name));
		} catch {
			continue;
		}
		if (isSpecial(info)) continue;
		ctx.seen += 1;
		nodes.push({
			name,
			relPath,
			isDir: info.isDirectory(),
			mtimeMs: info.mtimeMs,
			size: info.isDirectory() ? 0 : info.size,
			depth: childDepth,
			unreadable: false,
			children: [],
			droppedCount: 0,
		});
	}

	nodes.sort(byRecency);

	let kept = nodes;
	let droppedCount = 0;
	if (perDirLimit !== null && nodes.length > perDirLimit) {
		kept =
			perDirLimit <= 1
				? nodes.slice(0, Math.max(0, perDirLimit))
				: [...nodes.slice(0, perDirLimit - 1), nodes[nodes.length - 1] as TreeNode];
		droppedCount = nodes.length - perDirLimit;
		ctx.truncated = true;
	}
	ctx.entries += kept.length;

	if (childDepth < maxDepth) {
		for (const node of kept) {
			if (!node.isDir) continue;
			if (expired(ctx)) break;
			const sub = await scanDirectory(
				join(dirPath, node.name),
				node.relPath,
				childDepth + 1,
				rules,
				ctx,
				maxDepth,
				perDirLimit,
			);
			if (sub === undefined) {
				node.unreadable = true;
				ctx.unreadable += 1;
				continue;
			}
			node.children = sub.children;
			node.droppedCount = sub.droppedCount;
		}
	}

	return { children: kept, droppedCount };
}

function renderNode(node: TreeNode, out: RenderedLine[]): void {
	if (node.depth === 0) {
		out.push({ text: ".", depth: 0, isRoot: true });
	} else {
		const indent = "  ".repeat(node.depth);
		const suffix = node.isDir ? "/" : "";
		const unreadable = node.unreadable ? " [unreadable]" : "";
		const parts = [`${indent}- ${node.name}${suffix}${unreadable}`];
		if (!node.isDir) parts.push(formatBytes(node.size));
		const mtime = formatStableMtime(node.mtimeMs);
		if (mtime) parts.push(mtime);
		out.push({ text: parts.join(" "), depth: node.depth, isRoot: false });
	}

	if (node.droppedCount === 0) {
		for (const child of node.children) renderNode(child, out);
		return;
	}

	// 布局：newest 若干项 -> `… N more` -> 最旧一项。
	const recent = node.children.slice(0, -1);
	const oldest = node.children[node.children.length - 1];
	for (const child of recent) renderNode(child, out);
	out.push({
		text: `${"  ".repeat(node.depth + 1)}- ${ELLIPSIS} ${node.droppedCount} more`,
		depth: node.depth + 1,
		isRoot: false,
	});
	if (oldest) renderNode(oldest, out);
}

/** 按行数限额裁剪：先删最深、最靠后的行，深度 0 与 1 的结构始终保留。 */
function applyLineCap(
	lines: readonly RenderedLine[],
	lineCap: number | null,
): { lines: RenderedLine[]; elided: number } {
	if (lineCap === null || lines.length <= lineCap) return { lines: [...lines], elided: 0 };
	const PROTECTED_DEPTH = 1;
	const target = Math.max(1, lineCap - 1);
	const removable = lines
		.map((line, index) => ({ line, index }))
		.filter(({ line }) => !line.isRoot && line.depth > PROTECTED_DEPTH)
		.sort((a, b) => b.line.depth - a.line.depth || b.index - a.index)
		.slice(0, lines.length - target);
	if (removable.length === 0) return { lines: [...lines], elided: 0 };
	const removed = new Set(removable.map((item) => item.index));
	const kept = lines.filter((_, index) => !removed.has(index));
	kept.push({ text: `[${ELLIPSIS}${removable.length}ln elided${ELLIPSIS}]`, depth: 0, isRoot: false });
	return { lines: kept, elided: removable.length };
}

/**
 * 构建工作区目录树。
 *
 * 根目录不可读、扫描超时或任何未预期异常都返回空树（`rendered === ""`）并带上
 * 相应标记，调用方据此决定是否注入。
 */
export async function buildWorkspaceTree(root: string, options: TreeOptions = {}): Promise<DirectoryTree> {
	const rootPath = resolve(root);
	const timeoutMs = options.timeoutMs ?? 5000;
	const ctx: ScanContext = {
		entries: 0,
		seen: 0,
		maxEntries: Math.max(1, options.maxEntries ?? 10000),
		unreadable: 0,
		deadline: Date.now() + Math.max(0, timeoutMs),
		truncated: false,
		timedOut: false,
		includeHidden: options.includeHidden ?? true,
		excluded: new Set(options.excludedDirs ?? DEFAULT_EXCLUDED_DIRS),
	};
	// 根的子节点为深度 1；maxDepth 低于 1 时只会剩下一行根，所以收口到 1。
	const maxDepth = Math.max(1, options.maxDepth ?? 3);
	const perDirLimit = options.perDirLimit === undefined ? 12 : options.perDirLimit;
	const lineCap = options.lineCap === undefined ? 120 : options.lineCap;
	try {
		const scanned = await scanDirectory(rootPath, "", 1, [], ctx, maxDepth, perDirLimit);
		if (scanned === undefined) return { ...emptyTree(rootPath), unreadable: 1 };
		if (ctx.timedOut) return { ...emptyTree(rootPath), timedOut: true, unreadable: ctx.unreadable };

		const rootNode: TreeNode = {
			name: ".",
			relPath: "",
			isDir: true,
			mtimeMs: 0,
			size: 0,
			depth: 0,
			unreadable: false,
			children: scanned.children,
			droppedCount: scanned.droppedCount,
		};
		const raw: RenderedLine[] = [];
		renderNode(rootNode, raw);
		const capped = applyLineCap(raw, lineCap === null ? null : Math.max(2, lineCap));
		return {
			root: rootPath,
			rendered: capped.lines.map((line) => line.text).join("\n"),
			truncated: ctx.truncated || capped.elided > 0,
			totalLines: capped.lines.length,
			entries: ctx.entries,
			unreadable: ctx.unreadable,
			timedOut: false,
		};
	} catch {
		return emptyTree(rootPath);
	}
}
