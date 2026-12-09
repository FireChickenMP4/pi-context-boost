/**
 * pi-context-boost 扩展入口。
 *
 * 两件事，都只走 `@earendil-works/pi-coding-agent` 的公开 API：
 * 1) `before_agent_start` 把工作区目录树注入 `systemPromptOptions.sections.workspace_tree`。
 *    树按根目录缓存，同一快照重复构建字节一致，因此 Pi 的 section diff 只会追加一次 patch，
 *    不会每轮都改写 prompt 前缀。
 * 2) `tool_result` 只接管 `bash`：读回 `details.fullOutputPath` 的完整输出，用统一预算重建成
 *    head + tail 视图。`grep` / `find` / `ls` 不动，避免和内置同名工具定义抢注册。
 *
 * 不接管（保留内置行为）的情形：没有 `fullOutputPath`、文件读不到、文件超过读取上限、
 * 或者完整输出其实没超预算。任何异常都安静退出，不让一次工具调用失败。
 */

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	type BeforeAgentStartEvent,
	type BeforeAgentStartEventResult,
	type ExtensionAPI,
	isBashToolResult,
	type ToolResultEvent,
	type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { type OutputBudgetOptions, truncateOutput } from "./budget.ts";
import { buildWorkspaceTree, type DirectoryTree, type TreeOptions } from "./tree.ts";

/** 注入到系统提示里的 section 名；会被 Pi 包成 `<workspace_tree>…</workspace_tree>`。 */
export const SECTION_NAME = "workspace_tree";

/** 完整输出文件的默认读取上限：更大的日志不接管，保留内置 tail 视图。 */
export const DEFAULT_MAX_FULL_OUTPUT_BYTES = 8 * 1024 * 1024;

/** bash 输出预算默认值：总量 50KB，其中头部 20KB，3000 行。 */
export const DEFAULT_BASH_BUDGET: OutputBudgetOptions = {
	maxBytes: 50 * 1024,
	maxLines: 3000,
	headBytes: 20 * 1024,
};

export interface ContextBoostOptions {
	/** 目录树参数，见 {@link TreeOptions}。 */
	tree?: TreeOptions;
	/** bash 输出预算，见 {@link OutputBudgetOptions}。 */
	budget?: OutputBudgetOptions;
	/** 完整输出文件读取上限（字节）。 */
	maxFullOutputBytes?: number;
	/** section 名覆盖，默认 {@link SECTION_NAME}。 */
	sectionName?: string;
}

type BashToolResultEvent = Extract<ToolResultEvent, { toolName: "bash" }>;

/** 树被裁剪时提示下钻，否则只提示可以按需查看；两种情况都只占一行。 */
const HINT_TRUNCATED =
	"Some entries were elided to keep this short; use find, grep, or read to drill into a directory.";
const HINT_COMPLETE = "Use find, grep, or read to drill into any directory.";

function describeTree(tree: DirectoryTree): string {
	return `${tree.rendered}\n\n${tree.truncated ? HINT_TRUNCATED : HINT_COMPLETE}`;
}

/**
 * 注册扩展。
 *
 * `options` 只服务于测试与后续配置化，`pi -e` 加载时按默认值运行。
 */
export default function piContextBoost(pi: ExtensionAPI, options: ContextBoostOptions = {}): void {
	const treeOptions = options.tree ?? {};
	const budget = options.budget ?? DEFAULT_BASH_BUDGET;
	const maxFullOutputBytes = options.maxFullOutputBytes ?? DEFAULT_MAX_FULL_OUTPUT_BYTES;
	const sectionName = options.sectionName ?? SECTION_NAME;

	// 同会话同根复用一次扫描：重复构建会重新 stat，树也可能因为无关的 mtime 抖动而变字节。
	let cachedRoot: string | undefined;
	let cachedTree: DirectoryTree | undefined;

	const treeFor = async (root: string): Promise<DirectoryTree> => {
		if (cachedRoot === root && cachedTree) return cachedTree;
		const tree = await buildWorkspaceTree(root, treeOptions);
		cachedRoot = root;
		cachedTree = tree;
		return tree;
	};

	pi.on("before_agent_start", async (event: BeforeAgentStartEvent): Promise<BeforeAgentStartEventResult | undefined> => {
		try {
			const cwd = event.systemPromptOptions.cwd;
			if (!cwd) return;
			const tree = await treeFor(resolve(cwd));
			// 空树（根不可读、超时）或空目录（只有一行根）不注入，免得只多出一对空标签。
			if (!tree.rendered || tree.entries === 0) return;
			event.systemPromptOptions.sections[sectionName] = describeTree(tree);
		} catch {
			return;
		}
	});

	pi.on("tool_result", async (event: ToolResultEvent): Promise<ToolResultEventResult | undefined> => {
		// 只接管 bash；`isBashToolResult` 是 pi 导出的类型守卫。
		if (!isBashToolResult(event)) return;
		try {
			return await rebuildBashOutput(event, budget, maxFullOutputBytes);
		} catch {
			return;
		}
	});
}

/**
 * 用完整输出重建 bash 的工具结果。
 *
 * 必须显式回传 `details` 与 `structuredContent`：Pi 的 `tool_result` patch 语义是
 * "返回什么就用什么"，漏掉的字段会被清空，codemode 依赖的 `output` 就会消失。
 */
async function rebuildBashOutput(
	event: BashToolResultEvent,
	budget: OutputBudgetOptions,
	maxFullOutputBytes: number,
): Promise<ToolResultEventResult | undefined> {
	const fullOutputPath = event.details?.fullOutputPath;
	if (!fullOutputPath) return;

	const info = await stat(fullOutputPath).catch(() => undefined);
	if (!info?.isFile()) return;
	// 超大日志整读会占满内存：这类输出保留内置 tail 视图，仍可从路径自行读取。
	if (info.size > maxFullOutputBytes) return;

	const fullText = await readFile(fullOutputPath, "utf8").catch(() => undefined);
	if (fullText === undefined) return;

	const result = truncateOutput(fullText, budget);
	// 完整输出本来就在预算内，没必要改写内置结果。
	if (!result.truncated) return;

	// 图片等非文本块原样保留，文本块合并成一段重建后的正文。
	const content: BashToolResultEvent["content"] = event.content.filter((block) => block.type !== "text");
	content.push({
		type: "text",
		text: `${result.body}\n\n[${result.notice}. Full output: ${fullOutputPath}]`,
	});

	return {
		content,
		details: event.details,
		...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		...(event.usage === undefined ? {} : { usage: event.usage }),
	};
}
