import { correlateEcho, type EchoMetric } from "@genesiscz/utils/meetings/echo";
import type { ChannelLayout } from "@genesiscz/utils/meetings/energy";
import type { Seat } from "../../sound";
import { type PhysicalAddress, type PhysicalSpan, type VerifiedPcm, validPhysicalSpan } from "./VerifiedPcm";

type ChannelRequest =
    | { readonly seat: Seat; readonly layout: ChannelLayout }
    | { readonly seat: Seat; readonly layout: "mono"; readonly recordedSeat: Seat };

export function channelForSeat(request: ChannelRequest): 0 | 1 | undefined {
    switch (request.layout) {
        case "left-mic":
            return request.seat === "mic" ? 0 : 1;
        case "right-mic":
            return request.seat === "mic" ? 1 : 0;
        case "mono":
            return request.seat === request.recordedSeat ? 0 : undefined;
        case "unknown":
            return undefined;
    }
}

interface ActivityMask {
    readonly id: string;
    readonly spans: readonly PhysicalSpan[];
}

type Unavailable = { kind: "unavailable"; reason: string };

export interface ChannelObservation {
    address: PhysicalAddress;
    activity: { kind: "observed"; id: string; durationSamples: number } | Unavailable;
    rms: number;
    echo: { kind: "observed"; reference: PhysicalAddress; metric: EchoMetric } | Unavailable;
}

function measuredDuration(mask: ActivityMask | undefined, window: PhysicalSpan): ChannelObservation["activity"] {
    if (!mask?.id || !mask.spans.every(validPhysicalSpan)) {
        return { kind: "unavailable", reason: "No validated activity mask" };
    }

    let durationSamples = 0;
    let end = window.fromSample;
    for (const span of mask.spans.toSorted((a, b) => a.fromSample - b.fromSample)) {
        const to = Math.min(span.toSample, window.toSample);
        durationSamples += Math.max(0, to - Math.max(end, span.fromSample));
        end = Math.max(end, to);
    }

    return { kind: "observed", id: mask.id, durationSamples };
}

function observeEcho(pcm: VerifiedPcm, samples: Float32Array, call?: VerifiedPcm): ChannelObservation["echo"] {
    const { address } = pcm;
    const reference = call?.address;
    if (
        !call ||
        !reference ||
        (address.track !== "source-mic" && address.track !== "mic-raw") ||
        (reference.track !== "source-call" && reference.track !== "system") ||
        reference.lineageId === address.lineageId ||
        reference.clockMapId !== address.clockMapId ||
        reference.sampleRate !== address.sampleRate ||
        reference.fromSample !== address.fromSample ||
        reference.toSample !== address.toSample
    ) {
        return { kind: "unavailable", reason: "No separate call reference on the same physical sample clock" };
    }

    const metric = correlateEcho({ mic: samples, call: call.copySamples(), rate: address.sampleRate });
    return { kind: "observed", reference, metric };
}

/** Activity is timed evidence. Level and possible lagged copies are observations of the waveform. */
export function observeChannels(options: {
    pcm: VerifiedPcm;
    activity?: ActivityMask;
    echoReference?: VerifiedPcm;
}): ChannelObservation {
    const { pcm, activity, echoReference } = options;
    const samples = pcm.copySamples();
    return {
        address: pcm.address,
        activity: measuredDuration(activity, pcm.address),
        rms: Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length),
        echo: observeEcho(pcm, samples, echoReference),
    };
}
