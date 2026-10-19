import { readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SEPARATOR = " --- ";
const WIDGET_KEY = "pi-modes";

export const modeSuffix = (text: string): string => (text === "" ? "" : `${SEPARATOR}${text}`);

export function replaceModeSuffix(input: string, previousText: string, nextText: string): string {
	const previousSuffix = modeSuffix(previousText);
	const nextSuffix = modeSuffix(nextText);
	return previousSuffix !== "" && input.includes(previousSuffix)
		? input.replace(previousSuffix, nextSuffix)
		: `${input}${nextSuffix}`;
}

export function transformModeInput(text: string, modeText: string): string {
	const suffix = modeSuffix(modeText);
	return !suffix || text.endsWith(suffix) ? text : `${text}${suffix}`;
}

async function readModesDirectory(directory: string, modes: Map<string, string>): Promise<void> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
	if (entries === null) return;
	const files = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const file of files) {
		const body = (await readFile(resolve(directory, file.name), "utf8")).trim();
		modes.set(basename(file.name, ".md"), body);
	}
}

export async function loadConfiguredModes(directories: readonly string[]): Promise<[string, string][]> {
	const configured = new Map<string, string>();
	for (const directory of directories) await readModesDirectory(directory, configured);
	return configured.size > 0 ? [...configured] : [["exec", ""]];
}

export default function (pi: ExtensionAPI) {
	let modes: [string, string][] = [["exec", ""]];
	let modeIndex = 0;
	let activeContext: ExtensionContext | undefined;
	let removeTerminalInputListener: (() => void) | undefined;

	const showMode = (ctx: ExtensionContext): void => {
		const [name, text] = modes[modeIndex];
		const content = name === "exec" && text === "" ? undefined : [name];
		ctx.ui.setWidget(WIDGET_KEY, content, { placement: "belowEditor" });
	};

	const changeMode = (nextModeIndex: number, ctx: ExtensionContext): void => {
		if (nextModeIndex === modeIndex) return;

		if (ctx.mode === "tui") {
			const input = ctx.ui.getEditorText();
			const nextInput = replaceModeSuffix(input, modes[modeIndex][1], modes[nextModeIndex][1]);
			if (nextInput !== input) ctx.ui.setEditorText(nextInput);
		}

		modeIndex = nextModeIndex;
		showMode(ctx);
	};

	pi.events.on("pi-modes:set", (event) => {
		if (typeof event !== "object" || event === null || !("name" in event) || typeof event.name !== "string") return;
		const nextModeIndex = modes.findIndex(([name]) => name === event.name);
		if (nextModeIndex === -1 || !activeContext) return;
		changeMode(nextModeIndex, activeContext);
	});

	pi.on("session_start", async (_event, ctx) => {
		activeContext = ctx;
		removeTerminalInputListener?.();
		removeTerminalInputListener = undefined;

		const directories = [resolve(PACKAGE_ROOT, "modes"), resolve(getAgentDir(), "modes")];
		if (ctx.isProjectTrusted()) directories.push(resolve(ctx.cwd, ".modes"));
		modes = await loadConfiguredModes(directories);
		modeIndex = Math.max(
			0,
			modes.findIndex(([, text]) => text === ""),
		);
		showMode(ctx);

		if (ctx.mode !== "tui") return;

		removeTerminalInputListener = ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, "shift+tab")) return undefined;
			if (isKeyRepeat(data) || isKeyRelease(data)) return { consume: true };

			changeMode((modeIndex + 1) % modes.length, ctx);
			return { consume: true };
		});
	});

	pi.on("session_shutdown", (_event, ctx) => {
		activeContext = undefined;
		removeTerminalInputListener?.();
		removeTerminalInputListener = undefined;
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	});

	pi.on("input", (event) => {
		const text = transformModeInput(event.text, modes[modeIndex][1]);
		if (text === event.text) return { action: "continue" };
		return { action: "transform", text, images: event.images };
	});
}
