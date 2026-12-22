import type {
    AdminRevenueSummary,
    AdminUserTotals,
    AiCallRecord,
    PaymentRecord,
    VideoLogRecord,
    VideoWatchRecord,
    WebhookLogRecord,
} from "@app/youtube/lib/db.types";
import type {
    ActionHistoryGroup,
    AskCitation,
    AskSessionMessageRecord,
    AskSessionRecord,
    Channel,
    ChannelEnsureResult,
    ChannelHandle,
    CollectionKind,
    CollectionRecord,
    JobEvent,
    JobStage,
    LedgerPage,
    LlmEstimate,
    LockedArtifact,
    MeBillingContext,
    PipelineJob,
    PromptPreset,
    QaHistoryItem,
    QaSource,
    QueueStats,
    ShareSummary,
    SummaryFormat,
    SummaryLength,
    SummaryTone,
    TimestampedSummaryEntry,
    Transcript,
    UsageSummary,
    Video,
    VideoComment,
    VideoHistoryGroup,
    VideoId,
    VideoLite,
    VideoLongSummary,
    VideoReport,
    WatchlistEntry,
    YtRole,
    YtUser,
} from "@app/youtube/lib/types";
import type { UserSettings } from "@app/youtube/lib/user-settings";
import type { ExtensionConfig } from "@ext/shared/types";

export type ExtensionRequest =
    | { type: "config:get" }
    | { type: "api:health" }
    | { type: "config:set"; apiBaseUrl: string; serviceKey?: string }
    | { type: "api:listChannels" }
    | { type: "api:ensureChannel"; handle: ChannelHandle }
    | { type: "api:addChannel"; handle: ChannelHandle }
    | { type: "api:syncChannel"; handle: ChannelHandle }
    | { type: "api:listVideos"; channel?: ChannelHandle; since?: string; limit?: number; includeShorts?: boolean }
    | { type: "api:getVideo"; id: VideoId }
    | { type: "api:getTranscript"; id: VideoId; lang?: string; source?: "captions" | "ai" }
    | { type: "api:getComments"; id: VideoId }
    | { type: "api:getSummary"; id: VideoId; mode: "short" | "timestamped" | "long" }
    | {
          type: "api:generateSummary";
          id: VideoId;
          mode: "short" | "timestamped" | "long";
          force?: boolean;
          provider?: string;
          model?: string;
          targetBins?: number;
          tone?: SummaryTone;
          format?: SummaryFormat;
          length?: SummaryLength;
          presetId?: number;
          lang?: string;
      }
    | { type: "api:translateTranscript"; id: VideoId; lang: string }
    | { type: "api:patchMe"; outputLang?: string; ttsVoice?: string }
    | { type: "api:generateSummaryAudio"; id: VideoId; voice?: string }
    | {
          type: "api:askVideo";
          id: VideoId;
          question: string;
          topK?: number;
          provider?: string;
          model?: string;
          presetId?: number;
          sources?: QaSource[];
          scope?: "video" | "channel";
      }
    | { type: "api:setSpeakers"; id: VideoId; speakers: Array<{ idx: number; label: string }> }
    | { type: "api:startPipeline"; target: string; targetKind?: "video" | "channel" | "url"; stages: JobStage[] }
    | { type: "api:getJob"; id: number }
    | { type: "api:listModels" }
    | {
          type: "api:estimate";
          id: VideoId;
          mode: "short" | "timestamped" | "long";
          provider?: string;
          model?: string;
          /** Feature 08: quote the price for this output language (mirrors POST's lang-mismatch pricing). */
          lang?: string;
      }
    | { type: "api:register"; email: string; password: string }
    | { type: "api:login"; email: string; password: string }
    | { type: "api:logout" } // local-only: clears the stored token
    | { type: "api:me" }
    | { type: "api:topup"; amount?: number }
    | { type: "api:qaHistory"; id?: VideoId; limit?: number }
    | { type: "api:checkout"; packId: string }
    | { type: "api:subscribe"; planId: string }
    | { type: "api:getReferral" }
    | { type: "api:redeemReferral"; code: string }
    | { type: "api:ledger"; before?: number; limit?: number }
    | { type: "api:usageSummary" }
    | {
          type: "api:createShare";
          kind: "summary" | "qa";
          videoId: VideoId;
          mode?: "short" | "timestamped" | "long";
          qaHistoryId?: number;
      }
    | { type: "api:listShares" }
    | { type: "api:revokeShare"; slug: string }
    | { type: "api:listPresets"; kind?: "summary" | "insights" | "ask" }
    | { type: "api:createPreset"; name: string; kind: "summary" | "insights" | "ask"; instructions: string }
    | { type: "api:updatePreset"; id: number; name?: string; instructions?: string }
    | { type: "api:deletePreset"; id: number }
    | { type: "nav:openWatch"; id: string; t: number } // open watch page in a new tab (cross-video citation)
    | { type: "api:reportEstimate"; videoIds: string[] }
    | { type: "api:createReport"; videoIds: string[]; title?: string }
    | { type: "api:getReport"; id: number }
    | { type: "api:queueStats" }
    // Phase 4a — per-user collections / history / watchlist / digest.
    | { type: "api:listCollections" }
    | { type: "api:createCollection"; name: string; kind: CollectionKind; rule?: unknown }
    | { type: "api:getCollection"; id: number }
    | { type: "api:deleteCollection"; id: number }
    | { type: "api:addCollectionVideo"; id: number; videoId: string }
    | { type: "api:removeCollectionVideo"; id: number; videoId: string }
    | { type: "api:listThreads"; id: number }
    | { type: "api:getThread"; threadId: number }
    | { type: "api:askCollection"; id: number; question: string; threadId?: number; provider?: string; model?: string }
    | { type: "api:userHistory"; groupBy: "video" | "action"; limit?: number }
    | { type: "api:getWatchlist" }
    | { type: "api:addWatchlistChannel"; handle: string }
    | { type: "api:removeWatchlistChannel"; handle: string }
    | { type: "api:getDigest"; sinceDays?: number }
    | { type: "api:syncDigest" }
    // Phase 4b — admin panel (role admin|dev, server-gated).
    | {
          type: "api:adminUsers";
          q?: string;
          subscription?: string;
          sort?: "created" | "revenue" | "net" | "credits";
          dir?: "asc" | "desc";
          limit?: number;
          offset?: number;
      }
    | { type: "api:adminUser"; id: number }
    | { type: "api:adminAiCalls"; provider?: string; action?: string; userId?: number; limit?: number; offset?: number }
    | { type: "api:adminWebhookLogs"; outcome?: string; limit?: number; offset?: number }
    | { type: "api:adminJobs"; status?: string; limit?: number; offset?: number }
    | { type: "api:adminRevenue"; days?: number }
    // Phase 5 — user customization settings (auto-persisted).
    | { type: "api:getSettings" }
    | { type: "api:updateSettings"; patch: UserSettings };

export type ExtensionResponse = { ok: true; data: unknown } | { ok: false; error: string; code?: string };

export type ExtensionEvent = { type: "job:event"; event: JobEvent } | { type: "ws:status"; connected: boolean };

/** Window-bridge message: panel → content script. Empty `chapters` unmounts the ticks. */
export interface PlayerChaptersMessage {
    type: "player:chapters";
    videoId: string;
    chapters: Array<{ title: string; startSec: number }>;
}

/** Window-bridge message: content script → panel, 1 Hz playback position. */
export interface PlayerTimeMessage {
    type: "player:time";
    t: number;
}

export interface ExtensionApiMap {
    "config:get": ExtensionConfig;
    "api:health": unknown;
    "config:set": ExtensionConfig;
    "api:listChannels": { channels: Channel[] };
    "api:ensureChannel": ChannelEnsureResult;
    "api:addChannel": { added: ChannelHandle[] };
    "api:syncChannel": { enqueuedJobId: number; enqueuedJobIds?: number[] };
    "api:listVideos": { videos: Video[] };
    "api:getVideo": { video: Video; transcripts: Transcript[] };
    "api:getTranscript": { transcript: Transcript; speakerLabels?: Record<number, string> };
    "api:setSpeakers": { speakerLabels: Record<number, string> };
    "api:getComments": { comments: VideoComment[] };
    "api:getSummary":
        | (LockedArtifact & { mode?: "short" | "timestamped" | "long" })
        | {
              summary?: string | TimestampedSummaryEntry[] | VideoLongSummary | null;
              mode?: "short" | "timestamped" | "long";
              /** 2-letter ISO language the stored summary was generated in. */
              lang?: string;
              cached?: boolean;
              locked?: undefined;
          };
    "api:generateSummary": {
        summary?: string | TimestampedSummaryEntry[] | VideoLongSummary | null;
        mode?: "short" | "timestamped" | "long";
        /** 2-letter ISO language the summary was generated in. */
        lang?: string;
        cached?: boolean;
        jobId?: number;
        queuePosition?: number | null;
        status?: string;
        priority?: number;
        /** True when the call unlocked an existing shared artifact instead of generating. */
        reused?: boolean;
        creditsSpent?: number;
        credits?: number;
    };
    "api:translateTranscript": { transcript: Transcript; creditsSpent: number; credits: number };
    "api:patchMe": { user: YtUser };
    "api:generateSummaryAudio": { url: string; cached: boolean; creditsSpent: number; credits: number };
    "api:askVideo": {
        jobId: number;
        queuePosition?: number | null;
        status?: string;
        priority?: number;
        reused?: boolean;
        lang?: string;
        credits?: number;
        answer?: string;
        citations?: AskCitation[];
        creditsSpent?: number;
        historyId?: number;
        citedVideos?: Record<string, { title: string; uploadDate: string | null; thumbUrl: string | null }>;
    };
    "api:startPipeline": { job: PipelineJob };
    "api:getJob": { job: PipelineJob };
    "api:listModels": {
        presets: Array<{ label: string; provider: string; model: string; subscription?: boolean }>;
        /** summarize/qa arrive RESOLVED to the concrete pair the server would
         *  use (same resolution as the generate/qa routes), not the raw spec. */
        defaults: {
            summarize?: { provider: string; model: string } | null;
            qa?: { provider: string; model: string } | null;
            transcribe?: string | null;
            embed?: string | null;
        };
    };
    "api:estimate": LlmEstimate;
    "api:register": { user: YtUser; token: string };
    "api:login": { user: YtUser; token: string };
    "api:logout": { ok: true };
    "api:me": { user: YtUser; role: YtRole; billing: MeBillingContext };
    "api:queueStats": { queue: QueueStats };
    "api:topup": { user: YtUser };
    "api:qaHistory": { items: QaHistoryItem[] };
    "api:checkout": { url: string };
    "api:subscribe": { url: string };
    "api:getReferral": {
        code: string;
        referees: Array<{ email: string; redeemedAt: string; reward: number }>;
        totalEarned: number;
    };
    "api:redeemReferral": { reward: number; credits: number };
    "api:ledger": LedgerPage;
    "api:usageSummary": UsageSummary;
    "api:createShare": { slug: string; url: string };
    "api:listShares": { shares: ShareSummary[] };
    "api:revokeShare": { revoked: boolean };
    "api:listPresets": { presets: PromptPreset[] };
    "api:createPreset": { preset: PromptPreset };
    "api:updatePreset": { preset: PromptPreset };
    "api:deletePreset": { deleted: boolean };
    "nav:openWatch": { opened: true };
    "api:reportEstimate": { creditCost: number; membersNeedingSummary: number; perMemberCost: Record<string, number> };
    "api:createReport": { report: ReportRecordShape; jobId: number; creditsSpent: number; credits: number };
    "api:getReport": { report: ReportRecordShape; members: Record<string, ReportMemberMeta> };
    "api:listCollections": { collections: Array<CollectionRecord & { videoCount: number }> };
    "api:createCollection": { collection: CollectionRecord };
    "api:getCollection": { collection: CollectionRecord; videos: VideoLite[] };
    "api:deleteCollection": { deleted: boolean };
    "api:addCollectionVideo": { added: boolean };
    "api:removeCollectionVideo": { removed: boolean };
    "api:listThreads": { threads: AskSessionRecord[] };
    "api:getThread": { thread: AskSessionRecord; messages: AskSessionMessageRecord[] };
    "api:askCollection": { threadId: number; answer: string; toolCalls: number; creditsSpent: number; credits: number };
    "api:userHistory": {
        groupBy: "video" | "action";
        videos?: VideoHistoryGroup[];
        actions?: ActionHistoryGroup[];
        videosById: Record<string, VideoLite>;
    };
    "api:getWatchlist": { channels: WatchlistEntry[] };
    "api:addWatchlistChannel": { added: boolean };
    "api:removeWatchlistChannel": { removed: boolean };
    "api:getDigest": { since: string; channels: Array<{ handle: string; videos: VideoLite[] }> };
    "api:syncDigest": { enqueuedJobIds: number[] };
    "api:adminUsers": { users: AdminUserListItem[]; total: number; limit: number; offset: number };
    "api:adminUser": AdminUserProfile;
    "api:adminAiCalls": { aiCalls: AiCallRecord[]; total: number; limit: number; offset: number };
    "api:adminWebhookLogs": { webhookLogs: WebhookLogRecord[]; total: number; limit: number; offset: number };
    "api:adminJobs": { jobs: PipelineJob[]; queue: QueueStats; total: number; limit: number; offset: number };
    "api:adminRevenue": AdminRevenueSummary;
    "api:getSettings": { settings: UserSettings };
    "api:updateSettings": { settings: UserSettings };
}

/** One row of the admin users table (route maps `AdminUserRow` + role + net). */
export interface AdminUserListItem {
    id: number;
    email: string;
    role: YtRole;
    credits: number;
    revenueCents: number;
    aiCostUsd: number;
    netUsd: number;
    subscription: { planId: string | null; status: string } | null;
    createdAt: string;
    lastLoginAt: string | null;
}

/** The admin user drill-in (`GET /admin/users/:id`), unmasked emails. */
export interface AdminUserProfile {
    user: YtUser;
    role: YtRole;
    billing: MeBillingContext;
    totals: AdminUserTotals & { netUsd: number };
    ledger: LedgerPage["rows"];
    payments: PaymentRecord[];
    referral: {
        code: string | null;
        referees: Array<{ email: string; reward: number; redeemedAt: string }>;
        totalEarned: number;
        referredBy: { email: string; reward: number; redeemedAt: string } | null;
    };
    activity: { watched: VideoWatchRecord[]; logs: VideoLogRecord[] };
    jobs: PipelineJob[];
}

/** Wire shape of a stored report (subset of the server's report record). */
export interface ReportRecordShape {
    id: number;
    title: string;
    memberIds: string[];
    result: VideoReport | null;
    createdAt: string;
}

export interface ReportMemberMeta {
    title: string;
    uploadDate: string | null;
    thumbUrl: string | null;
}
