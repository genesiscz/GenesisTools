export function unit(vector: number[]): number[] | undefined {
    const length = Math.hypot(...vector);
    return length > 0 && Number.isFinite(length) ? vector.map((v) => v / length) : undefined;
}

export function addVector(sum: number[], vector: number[], sign: 1 | -1): void {
    for (let i = 0; i < sum.length; i++) {
        sum[i]! += sign * vector[i]!;
    }
}

/** Normalise each print before averaging, so a louder vector cannot dominate a person's prototype. */
export function meanVoice(embeddings: readonly number[][]): number[] | undefined {
    const sum = Array<number>(embeddings[0]?.length ?? 0).fill(0);
    for (const embedding of embeddings) {
        const vector = embedding.length === sum.length && unit(embedding);
        if (vector) {
            addVector(sum, vector, 1);
        }
    }
    return unit(sum);
}

export function dot(a: number[], b: number[]): number {
    let score = 0;
    for (let i = 0; i < a.length; i++) {
        score += a[i]! * b[i]!;
    }
    return score;
}
