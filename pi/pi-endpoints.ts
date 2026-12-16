// A pi extension that registers OpenAI-compatible endpoints from
// ~/.pi/agent/endpoints.json (seeded by the image or injected via the
// pi-endpoints cyac credential):
//
//	{
//	  "nanogpt": {
//	    "url": "http://nanogpt.cyac.internal",
//	    "models": ["z-ai/glm-5.3-flash", "z-ai/glm-5.3"]
//	  }
//	}
//
// <url>/models lists the models (<url>/models?detailed=true on NanoGPT) and
// <url>/chat/completions serves them. Optional fields on an endpoint are
// "name" (label in /model), "key" ($VAR or !command; defaults to "none"),
// "compat", and "subscription".
//
// When "models" is set, only matching IDs (exact strings, *-globs, or
// {"id": ...} override objects) are kept, in that order. Metadata comes from
// overrides, then the endpoint's response (NanoGPT capabilities, reasoning
// efforts, pricing, and [sub] tags), then pi's catalog, then defaults.
//
// Unreachable endpoints retry in the background up to once a minute. Updates
// to endpoints.json reload automatically, and /endpoints re-probes on demand.
import { exec } from "node:child_process";
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";

const FILE = join(getAgentDir(), "endpoints.json");
const TIMEOUT_MS = 10_000;
const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

type Def = Record<string, any> & { id: string };
type Subscription = { models?: string; usage?: string };
type Service = {
	match: string[];
	name: string;
	catalog?: string;
	modelsPath?: string;
	compat?: Record<string, any>;
	subscription?: Subscription;
};
export type Endpoint = {
	name: string;
	label?: string;
	baseUrl: string;
	apiKey: string;
	models?: Def[];
	modelsPath: string;
	compat?: Record<string, any>;
	subscription?: Subscription;
	catalog?: string;
};

const SERVICES: Service[] = [
	{
		match: ["nanogpt", "nano-gpt"],
		name: "NanoGPT",
		modelsPath: "models?detailed=true",
		subscription: { usage: "subscription/usage" },
		compat: { supportsReasoningEffort: true, thinkingFormat: "openai", maxTokensField: "max_tokens" },
	},
	{
		match: ["openrouter"],
		name: "OpenRouter",
		catalog: "openrouter",
		compat: { thinkingFormat: "openrouter" },
	},
];

function read(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

// glob turns patterns such as openai/gpt-5* into one anchored,
// case-insensitive expression.
function glob(patterns: string[]): RegExp {
	const escaped = patterns.map((p) => p.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*"));
	return new RegExp(`^(?:${escaped.join("|")})$`, "i");
}

export function parse(text: string): Endpoint[] {
	if (!text.trim()) return [];
	let root: unknown;
	try {
		root = JSON.parse(text);
	} catch (err) {
		console.warn(`[pi-endpoints] ${FILE}: ${(err as Error).message}`);
		return [];
	}
	if (typeof root !== "object" || root === null || Array.isArray(root)) {
		console.warn(`[pi-endpoints] ${FILE}: expected a JSON object`);
		return [];
	}
	const builtins = getBuiltinProviders() as string[];
	const out: Endpoint[] = [];
	for (const [name, raw] of Object.entries(root)) {
		const skip = (reason: string) => console.warn(`[pi-endpoints] ${FILE}: ${name}: skipped: ${reason}`);
		const entry: Record<string, any> = typeof raw === "string" ? { url: raw } : raw;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			skip("expected an object");
			continue;
		}
		const rawUrl = typeof entry.url === "string" ? entry.url : typeof entry.baseUrl === "string" ? entry.baseUrl : "";
		let protocol = "";
		try {
			protocol = new URL(rawUrl).protocol;
		} catch {
			// handled below
		}
		if (protocol !== "http:" && protocol !== "https:") {
			skip("missing or invalid url");
			continue;
		}
		// pi would send a built-in provider's stored key (auth.json) to this
		// URL instead of ours, and the entry would replace that provider.
		if (builtins.includes(name)) {
			skip(`${name} is one of pi's own providers; give the endpoint a name of its own`);
			continue;
		}
		let models: Def[] | undefined;
		if (entry.models !== undefined) {
			if (!Array.isArray(entry.models)) {
				skip("models must be an array");
				continue;
			}
			models = [];
			for (const item of entry.models) {
				if (typeof item === "string" && item.trim()) {
					models.push({ id: item.trim() });
				} else if (typeof item === "object" && item !== null && !Array.isArray(item) && typeof item.id === "string" && item.id.trim()) {
					models.push({ ...item, id: item.id.trim() });
				} else {
					console.warn(`[pi-endpoints] ${FILE}: ${name}: ignored invalid model entry`);
				}
			}
		}
		const baseUrl = rawUrl.replace(/\/+$/, "");
		const hay = `${name} ${baseUrl}`.toLowerCase();
		const service = SERVICES.find((s) => s.match.some((m) => hay.includes(m)));
		const rawKey = entry.key ?? entry.apiKey;
		const apiKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : "none";
		const compat =
			service?.compat || (typeof entry.compat === "object" && entry.compat !== null)
				? { ...service?.compat, ...entry.compat }
				: undefined;
		const subscription =
			entry.subscription === false
				? undefined
				: typeof entry.subscription === "object" && entry.subscription !== null
					? entry.subscription
					: service?.subscription;
		out.push({
			name,
			label: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : service?.name,
			baseUrl,
			apiKey,
			models,
			modelsPath: service?.modelsPath ?? "models",
			compat,
			subscription,
			catalog: service?.catalog,
		});
	}
	return out;
}

// What pi's own catalog says about a model ID: first that of the built-in
// provider the service is matched to, then any provider's, matched exactly or
// by the part after the last slash. Another provider's prices and request
// quirks don't apply, so those come only from the same provider.
let everyone: Map<string, any>;
function known(id: string, provider?: string): Partial<Def> {
	const same = (getBuiltinProviders() as string[]).includes(provider ?? "")
		? getBuiltinModels(provider as any).find((m) => m.id === id)
		: undefined;
	if (same) {
		const { reasoning, thinkingLevelMap, input, inputLimits, contextWindow, maxTokens, cost } = same;
		return { reasoning, thinkingLevelMap, input, inputLimits, contextWindow, maxTokens, cost, ...(same.api === "openai-completions" && { compat: same.compat }) };
	}
	if (!everyone) {
		everyone = new Map();
		for (const p of getBuiltinProviders()) {
			for (const m of getBuiltinModels(p)) {
				if (m.type !== "chat") continue;
				for (const key of [m.id, m.id.split("/").pop()!]) if (!everyone.has(key)) everyone.set(key, m);
			}
		}
	}
	const m = everyone.get(id) ?? everyone.get(id.split("/").pop()!);
	return m ? { reasoning: m.reasoning, input: m.input, contextWindow: m.contextWindow, maxTokens: m.maxTokens } : {};
}

// secret resolves a key the way pi does, for our own requests: !command
// from its output (within the request timeout), else $NAME and ${NAME}
// from the environment, with $$ for a literal $.
async function secret(key: string): Promise<string> {
	if (key.startsWith("!")) return (await promisify(exec)(key.slice(1), { timeout: TIMEOUT_MS })).stdout.trim();
	return key.replace(/\$\$|\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => (m === "$$" ? "$" : (process.env[a ?? b] ?? "")));
}

export type Listed = {
	id: string;
	name?: string | null;
	context_length?: number | null;
	context_window?: number | null;
	max_tokens?: number | null;
	max_output_tokens?: number | null;
	architecture?: { input_modalities?: string[] | null } | null;
	capabilities?: { reasoning?: boolean | null; vision?: boolean | null } | null;
	reasoning_efforts?: string[] | null;
	reasoning?: { supported_efforts?: string[] | null; toggleable?: boolean | null } | null;
	supported_parameters?: string[] | null;
	pricing?: {
		unit?: string | null;
		prompt?: number | string | null;
		completion?: number | string | null;
		cacheReadInputPer1kTokens?: number | null;
		cacheWriteInputPer1kTokens?: number | null;
	} | null;
	subscription?: { included?: boolean | null; inputTokenMultiplier?: number | null } | null;
};

function positive(n?: number | null): number | undefined {
	return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

function costFrom(p: Listed["pricing"]): Def["cost"] | undefined {
	if (!p || p.unit !== "per_million_tokens") return undefined;
	const rate = (v?: number | string | null) => {
		const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
		return Number.isFinite(n) && n >= 0 ? n : 0;
	};
	const per1k = (v?: number | null) =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 ? Number((v * 1000).toPrecision(12)) : 0;
	return {
		input: rate(p.prompt),
		output: rate(p.completion),
		cacheRead: per1k(p.cacheReadInputPer1kTokens),
		cacheWrite: per1k(p.cacheWriteInputPer1kTokens),
	};
}

function reasoningFrom(m: Listed): Partial<Def> {
	const cap = m.capabilities?.reasoning;
	if (cap == null) return {};
	if (!cap) return { reasoning: false };

	const efforts = m.reasoning?.supported_efforts ?? m.reasoning_efforts;
	if (Array.isArray(efforts) && efforts.length > 0) {
		const set = new Set(efforts);
		if (LEVELS.some((l) => set.has(l))) {
			const map: Record<string, string | null> = {};
			if (set.has("none")) map.off = "none";
			else if (m.reasoning?.toggleable !== true) map.off = null;
			for (const level of LEVELS) map[level] = set.has(level) ? level : null;
			return { reasoning: true, thinkingLevelMap: map, compat: { supportsReasoningEffort: true } };
		}
	}

	if (Array.isArray(m.supported_parameters)) {
		const toggleable = m.reasoning?.toggleable === true;
		if (m.supported_parameters.includes("reasoning_effort")) {
			return {
				reasoning: true,
				...(m.reasoning?.toggleable === false && { thinkingLevelMap: { off: null } }),
				compat: { supportsReasoningEffort: true },
			};
		}
		const thinkingFormat =
			toggleable && m.supported_parameters.includes("thinking")
				? "deepseek"
				: toggleable && m.supported_parameters.includes("reasoning")
					? "together"
					: undefined;
		return {
			reasoning: true,
			thinkingLevelMap: { ...(toggleable ? {} : { off: null }), minimal: null, low: null, high: null, xhigh: null, max: null },
			compat: { supportsReasoningEffort: false, ...(thinkingFormat && { thinkingFormat }) },
		};
	}

	return { reasoning: true };
}

export function discovered(m: Listed): Partial<Def> {
	const modalities = m.architecture?.input_modalities;
	const vision = Array.isArray(modalities) ? modalities.includes("image") : m.capabilities?.vision;
	const r = reasoningFrom(m);
	return Object.fromEntries(
		Object.entries({
			...r,
			input: vision == null ? undefined : vision ? ["text", "image"] : ["text"],
			contextWindow: positive(m.context_length) ?? positive(m.context_window),
			maxTokens: positive(m.max_output_tokens) ?? positive(m.max_tokens),
			cost: costFrom(m.pricing),
		}).filter(([, v]) => v !== undefined),
	);
}

async function get(e: Endpoint, path: string, signal?: AbortSignal): Promise<any> {
	const url = new URL(path, `${e.baseUrl}/`).href;
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const res = await fetch(url, {
		headers: e.apiKey === "none" ? {} : { Authorization: `Bearer ${await secret(e.apiKey)}` },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	return res.json();
}

async function ids(e: Endpoint, path: string): Promise<Map<string, Listed>> {
	const { data } = (await get(e, path)) as { data?: Listed[] };
	if (!Array.isArray(data)) throw new Error(`${path}: no data list`);
	return new Map(data.filter((m) => typeof m?.id === "string").map((m) => [m.id, m]));
}

export async function probe(e: Endpoint) {
	const listed = await ids(e, e.modelsPath);
	const sub = e.subscription?.models;
	const covered = sub
		? await ids(e, sub).catch((err) => {
				console.warn(`[pi-endpoints] ${e.name}: no subscription tags: ${why(err)}`);
				return new Map();
			})
		: new Map();
	let wanted: Def[];
	if (!e.models) {
		wanted = [...listed.keys()].map((id) => ({ id }));
	} else {
		wanted = [];
		const seen = new Set<string>();
		for (const d of e.models) {
			if (d.id.includes("*")) {
				const re = glob([d.id]);
				for (const id of listed.keys()) {
					if (re.test(id) && !seen.has(id)) {
						seen.add(id);
						wanted.push({ ...d, id });
					}
				}
			} else if (listed.has(d.id) && !seen.has(d.id)) {
				seen.add(d.id);
				wanted.push(d);
			}
		}
	}
	return wanted.map((d) => {
		const m = listed.get(d.id)!;
		const k = known(d.id, e.catalog);
		const { compat: rCompat, ...rFields } = discovered(m);
		const def = {
			name: (typeof m.name === "string" && m.name) || d.id,
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 16384,
			...k,
			...rFields,
			...d,
			compat: { ...k.compat, ...e.compat, ...rCompat, ...d.compat },
		};
		const isSub = m.subscription?.included === true || covered.has(d.id);
		const mult = m.subscription?.inputTokenMultiplier;
		const tag = typeof mult === "number" && Number.isFinite(mult) && mult > 1 ? `[sub ${mult}x]` : "[sub]";
		return isSub && !def.name.endsWith(` ${tag}`) ? { ...def, name: `${def.name} ${tag}` } : def;
	});
}

// usage formats one counter of NanoGPT's subscription usage.
function usage(label: string, c?: { used?: number; remaining?: number; percentUsed?: number; resetAt?: number } | null) {
	if (!c || c.used == null) return `${label} unknown`;
	const pct = Math.round((c.percentUsed ?? 0) * 100);
	const reset = c.resetAt ? `, resets ${new Date(c.resetAt).toLocaleString()}` : "";
	return `${label} ${pct}% (${c.used.toLocaleString()} used, ${(c.remaining ?? 0).toLocaleString()} left${reset})`;
}

// why says why a request failed: fetch only says "fetch failed" and keeps
// the reason (ENOTFOUND, ECONNREFUSED, ...) in its cause.
function why(err: unknown): string {
	const e = err as Error & { cause?: { code?: string; message?: string } };
	return e.cause?.code ?? e.cause?.message ?? e.message;
}

export default async function (pi: ExtensionAPI) {
	let endpoints: Endpoint[] = [];
	let lastText: string | undefined;
	const registered = new Set<string>();
	const pending = new Set<Endpoint>();
	const timers = new Set<NodeJS.Timeout>();
	let watcher: FSWatcher | undefined;
	let watchTimer: NodeJS.Timeout | undefined;
	let sessionActive = false;
	let notifyUI: ((msg: string) => void) | undefined;
	// generation advances on shutdown and on config reload so in-flight
	// probes and retry timers from an older state stop immediately.
	let generation = 0;

	const clearTimers = () => {
		for (const t of timers) clearTimeout(t);
		timers.clear();
	};

	const register = (e: Endpoint, models: Awaited<ReturnType<typeof probe>>) => {
		pi.registerProvider(e.name, {
			name: e.label ?? e.name,
			baseUrl: e.baseUrl,
			apiKey: e.apiKey,
			api: "openai-completions",
			models,
		});
		registered.add(e.name);
	};

	const ask = async (e: Endpoint, quiet = false, current = () => true): Promise<number | undefined> => {
		try {
			const models = await probe(e);
			if (!current()) return undefined;
			register(e, models);
			return models.length;
		} catch (err) {
			if (!quiet && current()) console.warn(`[pi-endpoints] ${e.name}: ${why(err)}; retrying`);
			return undefined;
		}
	};

	// Retry what didn't answer, from the session (not the factory, which
	// also runs for --list-models), backing off from 2s to once a minute.
	const startRetries = (mine: number) => {
		for (const e of pending) {
			let wait = 2000;
			const retry = () => {
				const t = setTimeout(async () => {
					timers.delete(t);
					if (!pending.has(e) || generation !== mine) return;
					const count = await ask(e, true, () => generation === mine);
					if (generation !== mine) return;
					if (count !== undefined) {
						pending.delete(e);
						notifyUI?.(`${e.name} answered; its models are in /model`);
					} else {
						wait = Math.min(wait * 2, 60_000);
						retry();
					}
				}, wait);
				t.unref();
				timers.add(t);
			};
			retry();
		}
	};

	const reload = async (notify = false) => {
		const text = read(FILE);
		lastText = text;
		const mine = ++generation;
		clearTimers();
		pending.clear();

		const next = parse(text ?? "");
		const nextNames = new Set(next.map((e) => e.name));
		for (const name of [...registered]) {
			if (!nextNames.has(name)) {
				pi.unregisterProvider(name);
				registered.delete(name);
			}
		}
		endpoints = next;

		const counts = await Promise.all(
			next.map(async (e) => {
				const count = await ask(e, false, () => generation === mine);
				if (generation !== mine) return undefined;
				if (count === undefined) {
					register(e, []);
					pending.add(e);
				}
				return count;
			}),
		);
		if (generation !== mine) return;
		if (sessionActive) startRetries(mine);
		if (notify && notifyUI) {
			const summary = next.map((e, i) => `${e.name}: ${counts[i] !== undefined ? `${counts[i]} models` : "retrying"}`).join(", ");
			notifyUI(summary ? `reloaded ${FILE} (${summary})` : `reloaded ${FILE} (no endpoints)`);
		}
	};

	await reload(false);

	pi.on("session_start", async (_event, ctx) => {
		sessionActive = true;
		notifyUI = (msg: string) => {
			try {
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
			} catch {
				// the session this ctx belonged to has been replaced
			}
		};
		try {
			watcher = watch(getAgentDir(), (_ev, filename) => {
				if (filename && filename !== "endpoints.json") return;
				if (watchTimer) clearTimeout(watchTimer);
				watchTimer = setTimeout(() => {
					watchTimer = undefined;
					if (read(FILE) !== lastText) void reload(true);
				}, 100);
				watchTimer.unref();
			});
			watcher.unref();
		} catch {
			// directory absent; /endpoints or /reload still works
		}
		if (read(FILE) !== lastText) {
			void reload(true);
		} else {
			startRetries(generation);
		}
	});

	pi.on("session_shutdown", async () => {
		sessionActive = false;
		notifyUI = undefined;
		generation++;
		clearTimers();
		if (watchTimer) {
			clearTimeout(watchTimer);
			watchTimer = undefined;
		}
		watcher?.close();
		watcher = undefined;
	});

	pi.registerCommand("endpoints", {
		description: "Re-read ~/.pi/agent/endpoints.json and ask every endpoint for its models",
		handler: async (_args, ctx) => {
			if (read(FILE) !== lastText) {
				await reload(false);
			}
			const mine = generation;
			const lines = await Promise.all(
				endpoints.map(async (e) => {
					try {
						const models = await probe(e);
						if (generation === mine) {
							register(e, models);
							pending.delete(e);
						}
						return `${e.name}: ${models.length} models`;
					} catch (err) {
						return `${e.name}: ${why(err)}`;
					}
				}),
			);
			ctx.ui.notify(lines.join("\n") || `no endpoints in ${FILE}`, "info");
		},
	});

	pi.registerCommand("usage", {
		description: "Show subscription usage of the endpoints that have it",
		handler: async (_args, ctx) => {
			const withUsage = endpoints.filter((e) => e.subscription?.usage);
			const lines = await Promise.all(
				withUsage.map(async (e) => {
					try {
						const u = await get(e, e.subscription!.usage!);
						return [
							`${e.name}: ${u.state ?? (u.active ? "active" : "inactive")}`,
							usage("  daily input", u.dailyInputTokens),
							usage("  weekly input", u.weeklyInputTokens),
							...(u.routing?.recommendedMode ? [`  routing: ${u.routing.recommendedMode}`] : []),
						].join("\n");
					} catch (err) {
						return `${e.name}: ${why(err)}`;
					}
				}),
			);
			ctx.ui.notify(lines.join("\n") || "no endpoint has subscription usage", "info");
		},
	});
}
