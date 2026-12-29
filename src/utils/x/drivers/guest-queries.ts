import { isRecord } from "@genesiscz/utils/object";
import { at, text } from "../parse/pick";

/** One query of X's web client: its id changes when X ships a new build, the older ids keep answering for months. */
export interface GuestQuery {
    id: string;
    name: string;
    variables: Record<string, unknown>;
    features: Record<string, unknown>;
    fieldToggles: Record<string, unknown>;
}

export interface GuestQueries {
    conversation: GuestQuery;
    post: GuestQuery;
}

const ON = [
    "articles_preview_enabled",
    "c9s_tweet_anatomy_moderator_badge_enabled",
    "communities_web_enable_tweet_community_results_fetch",
    "content_disclosure_ai_generated_indicator_enabled",
    "content_disclosure_indicator_enabled",
    "creator_subscriptions_tweet_preview_api_enabled",
    "freedom_of_speech_not_reach_fetch_enabled",
    "graphql_is_translatable_rweb_tweet_is_translatable_enabled",
    "longform_notetweets_consumption_enabled",
    "longform_notetweets_rich_text_read_enabled",
    "post_ctas_fetch_enabled",
    "profile_label_improvements_pcf_label_in_post_enabled",
    "responsive_web_edit_tweet_api_enabled",
    "responsive_web_graphql_timeline_navigation_enabled",
    "responsive_web_grok_analysis_button_from_backend",
    "responsive_web_grok_analyze_post_followups_enabled",
    "responsive_web_grok_annotations_enabled",
    "responsive_web_grok_community_note_auto_translation_is_enabled",
    "responsive_web_grok_image_annotation_enabled",
    "responsive_web_grok_imagine_annotation_enabled",
    "responsive_web_grok_share_attachment_enabled",
    "responsive_web_grok_show_grok_translated_post",
    "responsive_web_jetfuel_frame",
    "responsive_web_nested_quote_preview_enabled",
    "responsive_web_profile_redirect_enabled",
    "responsive_web_twitter_article_tweet_consumption_enabled",
    "rweb_cashtags_composer_attachment_enabled",
    "rweb_cashtags_enabled",
    "rweb_sports_post_context_enabled",
    "standardized_nudges_misinfo",
    "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled",
    "view_counts_everywhere_api_enabled",
    "x_elections_post_context_enabled",
];

const OFF = [
    "longform_notetweets_inline_media_enabled",
    "premium_content_api_read_enabled",
    "responsive_web_enhance_cards_enabled",
    "responsive_web_grok_analyze_button_fetch_trends_enabled",
    "responsive_web_made_on_x_label_enabled",
    "rweb_conversational_replies_downvote_enabled",
    "rweb_tipjar_consumption_enabled",
    "rweb_video_screen_enabled",
    "verified_phone_label_enabled",
];

const FEATURES: Record<string, unknown> = Object.fromEntries([
    ...ON.map((name) => [name, true]),
    ...OFF.map((name) => [name, false]),
]);

/** Read from X's web client on 2026-12-29. `readGuestQueries` replaces them when X stops answering these ids. */
export const GUEST_QUERIES: GuestQueries = {
    conversation: {
        id: "JSFuBgYJEe9FMyB4P9XwwA",
        name: "TweetDetail",
        variables: {
            with_rux_injections: false,
            rankingMode: "Relevance",
            includePromotedContent: false,
            withCommunity: true,
            withQuickPromoteEligibilityTweetFields: false,
            withBirdwatchNotes: true,
            withVoice: true,
        },
        features: FEATURES,
        fieldToggles: { withArticleRichContentState: true, withArticlePlainText: true },
    },
    post: {
        id: "U8lc5aomF5krJzZ9vJ9wxg",
        name: "TweetResultByRestId",
        variables: {
            withCommunity: false,
            includePromotedContent: false,
            withVoice: false,
            withBirdwatchNotes: true,
        },
        features: FEATURES,
        fieldToggles: { withArticleRichContentState: true, withArticlePlainText: true },
    },
};

/** A public document that a bot refreshes from X's web client every day (github.com/fa0311/twitter-openapi). */
export const QUERY_DOCUMENT =
    "https://raw.githubusercontent.com/fa0311/twitter-openapi/main/src/config/placeholder.json";

function queryFrom(document: unknown, known: GuestQuery): GuestQuery {
    const id = text(at(document, `${known.name}.queryId`));
    const features = at(document, `${known.name}.features`);

    if (!id || !/^[\w-]{10,40}$/.test(id)) {
        return known;
    }

    return { ...known, id, features: isRecord(features) ? { ...features } : known.features };
}

/** The current ids and feature switches out of that document; what it lacks stays as it is built in. */
export function readGuestQueries(document: unknown): GuestQueries {
    return {
        conversation: queryFrom(document, GUEST_QUERIES.conversation),
        post: queryFrom(document, GUEST_QUERIES.post),
    };
}
