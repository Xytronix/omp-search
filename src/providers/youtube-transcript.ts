/**
 * Timestamped YouTube transcripts from SerpApi's `youtube_video_transcript`
 * engine, reached with the user's SerpApi key.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { type FetchImpl, type SearchParams, SearchProviderError } from "../search/types";
import { normalizeSearchText, withHardTimeout } from "../search/utils";
import { requestSerpApi, serpApiRecords } from "./serpapi";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
/** ~5 hours of speech; a longer transcript is cut with a note rather than returned without bound. */
const MAX_TRANSCRIPT_CHARS = 288_000;
const OEMBED_URL = "https://www.youtube.com/oembed";
/** The title is a nicety, so a slow oEmbed never holds up a transcript for longer than this. */
const OEMBED_TIMEOUT_MS = 5_000;
const TRANSCRIPT_JSON_RESTRICTOR =
	"transcript[].{snippet,start_time_text},chapters[].{chapter,start_time_text},available_transcripts[].{language_code,type,selected},error";

interface YouTubeChapter {
	title: string;
	start: string;
}

interface YouTubeTranscript {
	videoId: string;
	url: string;
	title?: string;
	channel?: string;
	/** Language of the transcript, when SerpApi names it. */
	language?: string;
	chapters: YouTubeChapter[];
	/** `m:ss text` lines in playback order. */
	lines: string[];
	/** Segments SerpApi returned; more than `lines.length` when the length limit cut the transcript. */
	totalSegments: number;
}

/**
 * The 11-character video id a YouTube URL (watch, youtu.be, shorts, embed,
 * live, v) or a bare id names, or `undefined` for anything else.
 */
export function youtubeVideoId(input: string): string | undefined {
	const text = input.trim();
	if (VIDEO_ID.test(text)) return text;
	let url: URL;
	try {
		url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		return undefined;
	}
	const host = url.hostname.replace(/^(www|m|music)\./, "");
	const [first, second] = url.pathname.split("/").filter(Boolean);
	let id: string | null | undefined;
	if (host === "youtu.be") id = first;
	else if (host === "youtube.com" || host === "youtube-nocookie.com") {
		id =
			first === "watch"
				? url.searchParams.get("v")
				: ["shorts", "embed", "live", "v"].includes(first ?? "")
					? second
					: undefined;
	}
	return id && VIDEO_ID.test(id) ? id : undefined;
}

/** Title and channel from YouTube's keyless oEmbed endpoint; omitted when it does not answer. */
async function fetchOEmbed(
	url: string,
	signal: AbortSignal | undefined,
	fetchImpl: FetchImpl,
): Promise<{ title?: string; channel?: string }> {
	try {
		const response = await fetchImpl(`${OEMBED_URL}?${new URLSearchParams({ url, format: "json" })}`, { signal });
		if (!response.ok) return {};
		const record = asRecord(await response.json());
		return {
			title: typeof record?.title === "string" ? record.title : undefined,
			channel: typeof record?.author_name === "string" ? record.author_name : undefined,
		};
	} catch {
		return {};
	}
}

/**
 * Fetch the transcript of `videoId` with the user's SerpApi key in one request,
 * cut at {@link MAX_TRANSCRIPT_CHARS}.
 *
 * # Errors
 * {@link SearchProviderError}: 404 when the video has no transcript, otherwise
 * as {@link requestSerpApi}. Aborts and timeouts propagate.
 */
export async function fetchYouTubeTranscriptDirect(
	videoId: string,
	apiKey: string,
	options: Pick<SearchParams, "signal" | "timeoutMs" | "fetch"> & { language?: string } = {},
): Promise<YouTubeTranscript> {
	const url = `https://www.youtube.com/watch?v=${videoId}`;
	const [data, meta] = await Promise.all([
		requestSerpApi(apiKey, {
			engine: "youtube_video_transcript",
			query: { v: videoId, language_code: options.language },
			jsonRestrictor: TRANSCRIPT_JSON_RESTRICTOR,
			provider: "serpapi-transcript",
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			fetch: options.fetch,
		}),
		fetchOEmbed(
			url,
			withHardTimeout(options.signal, Math.min(options.timeoutMs ?? OEMBED_TIMEOUT_MS, OEMBED_TIMEOUT_MS)),
			options.fetch ?? fetch,
		),
	]);
	const lines: string[] = [];
	let totalSegments = 0;
	let used = 0;
	for (const segment of serpApiRecords(data.transcript)) {
		const snippet = normalizeSearchText(segment.snippet);
		if (!snippet) continue;
		totalSegments++;
		if (used >= MAX_TRANSCRIPT_CHARS) continue;
		const line = `${normalizeSearchText(segment.start_time_text) ?? ""} ${snippet}`.trim();
		lines.push(line);
		used += line.length;
	}
	if (totalSegments === 0) {
		throw new SearchProviderError(
			"serpapi-transcript",
			`SerpApi returned no transcript segments for video ${videoId}.`,
			404,
		);
	}
	const selected = serpApiRecords(data.available_transcripts).find(entry => entry.selected === true);
	const code = normalizeSearchText(selected?.language_code);
	const notes = [
		selected?.type === "asr" ? "auto-generated" : undefined,
		// SerpApi answers with the video's default transcript when it lacks the requested language.
		code && options.language && code.toLowerCase() !== options.language.toLowerCase()
			? `${options.language} is not available`
			: undefined,
	].filter(Boolean);
	return {
		videoId,
		url,
		title: meta.title,
		channel: meta.channel,
		language: code && (notes.length > 0 ? `${code} (${notes.join(", ")})` : code),
		chapters: serpApiRecords(data.chapters).flatMap(entry => {
			const title = normalizeSearchText(entry.chapter);
			return title ? [{ title, start: normalizeSearchText(entry.start_time_text) ?? "" }] : [];
		}),
		lines,
		totalSegments,
	};
}

/** Markdown for a fetched transcript: header, chapters, then the timestamped lines. */
export function renderYouTubeTranscript(transcript: YouTubeTranscript): string {
	const parts = [`# ${transcript.title ?? `YouTube video ${transcript.videoId}`}`, ""];
	if (transcript.channel) parts.push(`**Channel:** ${transcript.channel}`);
	if (transcript.language) parts.push(`**Language:** ${transcript.language}`);
	parts.push(`**Video ID:** ${transcript.videoId}`, `**URL:** ${transcript.url}`, "");
	if (transcript.chapters.length > 0) {
		parts.push("## Chapters", "", ...transcript.chapters.map(chapter => `- ${chapter.start} ${chapter.title}`), "");
	}
	parts.push("## Transcript", "", ...transcript.lines);
	if (transcript.lines.length < transcript.totalSegments) {
		parts.push(
			"",
			`*Transcript cut after ${transcript.lines.length} of ${transcript.totalSegments} segments (length limit).*`,
		);
	}
	return `${parts.join("\n")}\n`;
}
