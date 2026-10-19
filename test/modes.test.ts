import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension, { loadConfiguredModes } from "../src/index.ts";

async function writeModesDir(directory: string, modes: Record<string, string>): Promise<void> {
	await mkdir(directory, { recursive: true });
	for (const [name, body] of Object.entries(modes)) {
		await writeFile(join(directory, `${name}.md`), body);
	}
}

test("falls back to exec when no directories are given", async () => {
	assert.deepEqual(Object.fromEntries(await loadConfiguredModes([])), { exec: "" });
});

test("falls back to exec when the given directory has no .md files", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-modes-empty-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeFile(join(directory, "notes.txt"), "ignored");
	assert.deepEqual(Object.fromEntries(await loadConfiguredModes([directory])), { exec: "" });
});

test("reads .md files, trims the body, and uses the filename as the mode name", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-modes-read-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await writeModesDir(directory, { review: "Review changes\n", plan: "  Plan changes  " });
	assert.deepEqual(Object.fromEntries(await loadConfiguredModes([directory])), {
		review: "Review changes",
		plan: "Plan changes",
	});
});

test("later directories override earlier directories", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-modes-override-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const a = join(root, "a");
	const b = join(root, "b");
	await writeModesDir(a, { shared: "A", "only-a": "A-only" });
	await writeModesDir(b, { shared: "B", "only-b": "B-only" });
	assert.deepEqual(Object.fromEntries(await loadConfiguredModes([a, b])), {
		shared: "B",
		"only-a": "A-only",
		"only-b": "B-only",
	});
});

test("ignores non-.md entries and subdirectories", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pi-modes-filter-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	await mkdir(join(directory, "sub"), { recursive: true });
	await writeFile(join(directory, "notes.txt"), "ignored");
	await writeFile(join(directory, "mode.md"), "included");
	assert.deepEqual(Object.fromEntries(await loadConfiguredModes([directory])), { mode: "included" });
});

test("replaces modes and cleans up runtime UI state", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-modes-runtime-"));
	const agentDirectory = join(root, "agent");
	const project = join(root, "project");
	const projectModes = join(project, ".modes");
	await Promise.all([mkdir(agentDirectory), mkdir(project)]);
	await writeModesDir(projectModes, {
		"test-plan": "Plan changes",
		"test-review": "Review changes",
	});
	const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
	t.after(async () => {
		if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
		await rm(root, { recursive: true, force: true });
	});

	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler>();
	let setMode: ((event: unknown) => void) | undefined;
	const api = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		events: {
			on(name: string, handler: (event: unknown) => void) {
				if (name === "pi-modes:set") setMode = handler;
				return () => {};
			},
		},
	} as unknown as ExtensionAPI;
	extension(api);

	let editorText = "draft";
	let projectTrusted = true;
	let widget: string[] | undefined;
	type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;
	let terminalInputHandler: TerminalInputHandler | undefined;
	const context = {
		cwd: project,
		mode: "tui",
		isProjectTrusted: () => projectTrusted,
		ui: {
			getEditorText: () => editorText,
			setEditorText: (text: string) => {
				editorText = text;
			},
			setWidget: (_key: string, content: string[] | undefined) => {
				widget = content;
			},
			onTerminalInput: (handler: TerminalInputHandler) => {
				terminalInputHandler = handler;
				return () => {
					if (terminalInputHandler === handler) terminalInputHandler = undefined;
				};
			},
			notify: () => {},
		},
	} as unknown as ExtensionContext;

	await handlers.get("session_start")?.({ reason: "startup" }, context);
	setMode?.({ name: "test-plan" });
	assert.equal(editorText, "draft --- Plan changes");
	assert.deepEqual(widget, ["test-plan"]);

	// Alphabetical order: test-plan is before test-review, so shift+tab goes to test-review.
	assert.deepEqual(terminalInputHandler?.("\x1b[Z"), { consume: true });
	assert.equal(editorText, "draft --- Review changes");
	assert.deepEqual(handlers.get("input")?.({ text: "question", images: [] }, context), {
		action: "transform",
		text: "question --- Review changes",
		images: [],
	});

	await rm(projectModes, { recursive: true, force: true });
	await writeModesDir(projectModes, { "test-reload": "Reloaded mode" });
	await handlers.get("session_start")?.({ reason: "reload" }, context);
	editorText = "draft";
	setMode?.({ name: "test-reload" });
	assert.equal(editorText, "draft --- Reloaded mode");

	projectTrusted = false;
	await handlers.get("session_start")?.({ reason: "reload" }, context);
	editorText = "untrusted draft";
	setMode?.({ name: "test-reload" });
	assert.equal(editorText, "untrusted draft");

	await handlers.get("session_shutdown")?.({ reason: "quit" }, context);
	assert.equal(widget, undefined);
	assert.equal(terminalInputHandler, undefined);
});
