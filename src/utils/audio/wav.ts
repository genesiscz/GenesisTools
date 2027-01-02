const HEADER_BYTES = 44;

/** The first bytes of a WAV file with so many bytes of interleaved 16-bit PCM behind them. */
export function wavHeader({ bytes, rate, channels }: { bytes: number; rate: number; channels: number }): Buffer {
    const header = Buffer.alloc(HEADER_BYTES);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + bytes, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(bytes, 40);
    return header;
}

/** 16-bit PCM of one channel as a WAV file. */
export function wavOfPcm16(pcm: Buffer, rate: number): Buffer {
    return Buffer.concat([wavHeader({ bytes: pcm.length, rate, channels: 1 }), pcm]);
}

/** The samples of a WAV file as `wavOfPcm16` writes it at this rate, or null for every other file. */
export function samplesOfWav(file: Buffer, rate: number): Float32Array | null {
    const bytes = file.length - HEADER_BYTES;

    if (
        bytes < 0 ||
        bytes % 2 !== 0 ||
        // The header holds the bytes of a second in 32 bits. Bytes that are no WAV file can name any rate.
        rate * 2 > 0xffff_ffff ||
        !file.subarray(0, HEADER_BYTES).equals(wavHeader({ bytes, rate, channels: 1 }))
    ) {
        return null;
    }

    // A copy, because the samples of a read are not aligned for 16-bit values.
    const pcm = new Int16Array(new Uint8Array(file.subarray(HEADER_BYTES)).buffer);
    return Float32Array.from(pcm, (value) => value / 32_767);
}

/** Float samples as 16-bit PCM, several channels interleaved. Every channel has the length of the first one. */
export function pcm16(channels: readonly Float32Array[]): Buffer {
    const frames = channels[0]?.length ?? 0;
    const samples = new Int16Array(frames * channels.length);

    for (const [channel, values] of channels.entries()) {
        for (let frame = 0; frame < frames; frame++) {
            samples[frame * channels.length + channel] = Math.round(Math.max(-1, Math.min(1, values[frame]!)) * 32_767);
        }
    }

    return Buffer.from(samples.buffer);
}
