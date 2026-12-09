/**
 * Stage 2 单测：扩展接线。
 *
 * 用只实现 `pi.on` 的桩代替 ExtensionAPI，直接拿到注册的 handler 调用，
 * 因此不需要真实模型、不需要起 pi 进程，也能覆盖两条接线：
 * 1) `before_agent_start` 注入 `sections.workspace_tree`，同根复用且字节稳定；
 * 2) `tool_result` 只接管 bash，从 `fullOutputPath` 重建 head+tail，
 *    并保留 `details` 与 `structuredContent`。
 */

import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { BeforeAgentStartEvent, ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import piContextBoost, { SECTION_NAME } from "../src/index.ts";

type Handler = (event: unknown, ctx?: unknown) => unknown;

interface Harness {
	pi: ExtensionAPI;
	handler: (name: "before_agent_start" | "tool_result") => Handler;
}

/** 只实现 `pi.on` 的桩：记录 handler，供测试直接调用。 */
function createHarness(): Harness {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
	} as unknown as ExtensionAPI;
	return {
		pi,
		handler: (name) => {
			const found = handlers.get(name);
			assert.ok(found, `未注册 handler: ${name}`);
			return found;
		},
	};
}

async function makeRoot(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-boost-"));
	for (const [rel, content] of Object.entries(files)) {
		const abs = join(root, rel);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, "utf8");
	}
	return root;
}

/** 最小化的 before_agent_start 事件：只填扩展会读的字段。 */
function beforeAgentStart(cwd: string): BeforeAgentStartEvent {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "hi",
		systemPrompt: "base prompt",
		systemPromptOptions: {
			cwd,
			sections: {},
			selectedTools: ["read", "bash"],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			appendSystemPrompt: "",
			contextFiles: [],
			skills: [],
		},
	} as unknown as BeforeAgentStartEvent;
}

interface BashFixtureInput {
	fullOutputPath?: string;
	details?: unknown;
	content?: unknown[];
	structuredContent?: unknown;
	usage?: unknown;
}

function bashResult(input: BashFixtureInput = {}): ToolResultEvent {
	const content = input.content ?? [{ type: "text", text: "内置截断后的尾部视图" }];
	return {
		type: "tool_result",
		toolName: "bash",
		toolCallId: "call-1",
		input: { command: "seq 1 100" },
		content,
		details:
			input.details === undefined
				? { truncation: { truncated: true }, fullOutputPath: input.fullOutputPath }
				: input.details,
		...(input.structuredContent === undefined ? {} : { structuredContent: input.structuredContent }),
		...(input.usage === undefined ? {} : { usage: input.usage }),
		isError: false,
	} as unknown as ToolResultEvent;
}

function sectionsOf(event: BeforeAgentStartEvent): Record<string, string> {
	return event.systemPromptOptions.sections;
}

test("before_agent_start 注入 workspace_tree，含文件名与下钻提示", async (t) => {
	const root = await makeRoot({ "alpha.ts": "x", "src/beta.ts": "y" });
	t.after(() => rm(root, { recursive: true, force: true }));

	const { pi, handler } = createHarness();
	piContextBoost(pi, { tree: { maxDepth: 3 } });
	const event = beforeAgentStart(root);
	await handler("before_agent_start")(event);

	const section = sectionsOf(event)[SECTION_NAME];
	assert.equal(typeof section, "string");
	assert.match(section as string, /^\.[\s\S]*alpha\.ts/);
	assert.match(section as string, /- src\//);
	assert.match(section as string, /beta\.ts/);
	assert.match(section as string, /Use find, grep, or read to drill into any directory\.$/);
});

test("同一根二次触发输出字节完全一致（section diff 不会反复触发）", async (t) => {
	const root = await makeRoot({ "a.ts": "x", "z/deep/c.ts": "y" });
	t.after(() => rm(root, { recursive: true, force: true }));

	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const first = beforeAgentStart(root);
	const second = beforeAgentStart(root);
	await handler("before_agent_start")(first);
	await handler("before_agent_start")(second);
	assert.equal(sectionsOf(first)[SECTION_NAME], sectionsOf(second)[SECTION_NAME]);
	assert.equal(
		Buffer.compare(
			Buffer.from(sectionsOf(first)[SECTION_NAME] as string, "utf8"),
			Buffer.from(sectionsOf(second)[SECTION_NAME] as string, "utf8"),
		),
		0,
	);
});

test("根目录变化时重新构建", async (t) => {
	const rootA = await makeRoot({ "only-a.ts": "x" });
	const rootB = await makeRoot({ "only-b.ts": "y" });
	t.after(() => Promise.all([rm(rootA, { recursive: true, force: true }), rm(rootB, { recursive: true, force: true })]));

	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const eventA = beforeAgentStart(rootA);
	const eventB = beforeAgentStart(rootB);
	await handler("before_agent_start")(eventA);
	await handler("before_agent_start")(eventB);

	assert.match(sectionsOf(eventA)[SECTION_NAME] as string, /only-a\.ts/);
	assert.match(sectionsOf(eventB)[SECTION_NAME] as string, /only-b\.ts/);
	assert.equal((sectionsOf(eventB)[SECTION_NAME] as string).includes("only-a.ts"), false);
});

test("空目录不注入，不制造空标签", async (t) => {
	const root = await makeRoot({});
	t.after(() => rm(root, { recursive: true, force: true }));

	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const event = beforeAgentStart(root);
	await handler("before_agent_start")(event);
	assert.equal(Object.hasOwn(sectionsOf(event), SECTION_NAME), false);
});

test("根目录不存在时安静退出，不抛错", async () => {
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const event = beforeAgentStart(join(tmpdir(), "pi-boost-missing-root"));
	await assert.doesNotReject(async () => {
		await handler("before_agent_start")(event);
	});
	assert.equal(Object.hasOwn(sectionsOf(event), SECTION_NAME), false);
});

test("树被裁剪时提示里出现 elided 说明", async (t) => {
	const files: Record<string, string> = {};
	for (let i = 1; i <= 30; i++) files[`f${i}.ts`] = "x";
	const root = await makeRoot(files);
	t.after(() => rm(root, { recursive: true, force: true }));

	const { pi, handler } = createHarness();
	piContextBoost(pi, { tree: { perDirLimit: 5, lineCap: null } });
	const event = beforeAgentStart(root);
	await handler("before_agent_start")(event);
	const section = sectionsOf(event)[SECTION_NAME] as string;
	assert.match(section, /… 25 more/);
	assert.match(section, /Some entries were elided/);
});

test("cwd 非法时安静退出，不抛错", async () => {
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const event = beforeAgentStart("");
	(event.systemPromptOptions as { cwd: unknown }).cwd = 12345;
	await assert.doesNotReject(async () => {
		await handler("before_agent_start")(event);
	});
	assert.equal(Object.hasOwn(sectionsOf(event), SECTION_NAME), false);
});

test("section 名可覆盖", async (t) => {
	const root = await makeRoot({ "a.ts": "x" });
	t.after(() => rm(root, { recursive: true, force: true }));

	const { pi, handler } = createHarness();
	piContextBoost(pi, { sectionName: "repo_tree" });
	const event = beforeAgentStart(root);
	await handler("before_agent_start")(event);
	assert.equal(Object.hasOwn(sectionsOf(event), SECTION_NAME), false);
	assert.equal(typeof sectionsOf(event).repo_tree, "string");
});

test("bash tool_result：从完整输出重建 head + tail，并写明完整日志路径", async (t) => {
	const full = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
	const root = await makeRoot({ "out.log": full });
	t.after(() => rm(root, { recursive: true, force: true }));
	const logPath = join(root, "out.log");

	const structured = { output: "完整结构化输出", truncated: true, full_output_path: logPath };
	const { pi, handler } = createHarness();
	piContextBoost(pi, { budget: { maxBytes: 200, maxLines: 20, headBytes: 80 } });
	const event = bashResult({ fullOutputPath: logPath, structuredContent: structured });
	const patch = (await handler("tool_result")(event)) as
		| { content: { type: string; text?: string }[]; details?: { fullOutputPath?: string }; structuredContent?: unknown }
		| undefined;

	assert.ok(patch, "应返回 patch");
	const text = patch.content.filter((block) => block.type === "text").map((block) => block.text).join("");
	assert.match(text, /^line 1\n/, "头部必须保留，内置行为只给尾部");
	assert.match(text, /line 100/, "尾部必须保留");
	assert.match(text, /\[…\d+ln elided…\]/);
	assert.match(text, /Showing lines 1-\d+ and \d+-100 of 100/);
	assert.ok(text.endsWith(`Full output: ${logPath}]`), `结尾应收完整路径，实际：${text.slice(-80)}`);
	assert.equal(patch.content.length, 1);

	// 内置契约：details 与 structuredContent 都不能被清空。
	assert.deepEqual(patch.details, { truncation: { truncated: true }, fullOutputPath: logPath });
	assert.deepEqual(patch.structuredContent, structured);
});

test("bash tool_result：usage 原样保留", async (t) => {
	const root = await makeRoot({ "out.log": Array.from({ length: 80 }, (_, i) => `n${i}`).join("\n") });
	t.after(() => rm(root, { recursive: true, force: true }));
	const logPath = join(root, "out.log");
	const usage = { inputTokens: 11, outputTokens: 22, totalTokens: 33 };

	const { pi, handler } = createHarness();
	piContextBoost(pi, { budget: { maxBytes: 120, maxLines: 10, headBytes: 40 } });
	const patch = (await handler("tool_result")(bashResult({ fullOutputPath: logPath, usage }))) as
		| { usage?: unknown }
		| undefined;
	assert.deepEqual(patch?.usage, usage);
});

test("bash tool_result：非文本块原样保留，文本块合并成一段", async (t) => {
	const root = await makeRoot({ "out.log": Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n") });
	t.after(() => rm(root, { recursive: true, force: true }));
	const logPath = join(root, "out.log");
	const image = { type: "image", data: "AAAA", mimeType: "image/png" };

	const { pi, handler } = createHarness();
	piContextBoost(pi, { budget: { maxBytes: 120, maxLines: 10, headBytes: 40 } });
	const patch = (await handler("tool_result")(
		bashResult({ fullOutputPath: logPath, content: [image, { type: "text", text: "旧文本" }] }),
	)) as { content: { type: string }[] } | undefined;

	assert.ok(patch);
	assert.deepEqual(patch.content[0], image);
	assert.equal(patch.content.filter((block) => block.type === "text").length, 1);
	assert.equal(patch.content.at(-1)?.type, "text");
});

test("bash tool_result：没有 fullOutputPath 时不接管", async () => {
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const patch = await handler("tool_result")(bashResult({ details: { truncation: { truncated: true } } }));
	assert.equal(patch, undefined);
});

test("bash tool_result：完整输出文件不存在时不接管", async (t) => {
	const root = await makeRoot({});
	t.after(() => rm(root, { recursive: true, force: true }));
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const patch = await handler("tool_result")(bashResult({ fullOutputPath: join(root, "nope.log") }));
	assert.equal(patch, undefined);
});

test("bash tool_result：完整输出未超预算时不改写内置结果", async (t) => {
	const root = await makeRoot({ "small.log": "a\nb\nc" });
	t.after(() => rm(root, { recursive: true, force: true }));
	const logPath = join(root, "small.log");

	const { pi, handler } = createHarness();
	piContextBoost(pi, { budget: { maxBytes: 4096, maxLines: 100, headBytes: 1024 } });
	const patch = await handler("tool_result")(bashResult({ fullOutputPath: logPath }));
	assert.equal(patch, undefined);
});

test("bash tool_result：文件超过读取上限时保留内置视图", async (t) => {
	const root = await makeRoot({ "big.log": "x".repeat(200) });
	t.after(() => rm(root, { recursive: true, force: true }));
	const logPath = join(root, "big.log");

	const { pi, handler } = createHarness();
	piContextBoost(pi, { maxFullOutputBytes: 64, budget: { maxBytes: 40, maxLines: 5, headBytes: 16 } });
	const patch = await handler("tool_result")(bashResult({ fullOutputPath: logPath }));
	assert.equal(patch, undefined);
});

test("bash details 读取即抛错时安静退出，不抛错", async () => {
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const event = bashResult();
	// 取 details 就抛：必须被 handler 的兜底 catch 吃掉，不能冒泡成工具失败。
	Object.defineProperty(event, "details", {
		get() {
			throw new Error("boom");
		},
	});
	await assert.doesNotReject(async () => {
		await handler("tool_result")(event);
	});
	assert.equal(await handler("tool_result")(event), undefined);
});

test("非 bash 工具不被误改", async () => {
	const { pi, handler } = createHarness();
	piContextBoost(pi);
	const grepEvent = {
		type: "tool_result",
		toolName: "grep",
		toolCallId: "call-2",
		input: { pattern: "x" },
		content: [{ type: "text", text: "a.ts:1: x" }],
		details: { truncation: { truncated: true } },
		isError: false,
	} as unknown as ToolResultEvent;
	assert.equal(await handler("tool_result")(grepEvent), undefined);

	const findEvent = { ...grepEvent, toolName: "find" } as unknown as ToolResultEvent;
	assert.equal(await handler("tool_result")(findEvent), undefined);
});
