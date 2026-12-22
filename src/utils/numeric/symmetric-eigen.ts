export interface SymmetricEigen {
    /** Ascending. */
    readonly values: Float64Array;
    /** Row-major, n by n: the unit eigenvector of `values[j]` is column j, so entry i of it is `vectors[i * n + j]`. */
    readonly vectors: Float64Array;
}

/**
 * Every eigenvalue and eigenvector of a real symmetric matrix (row-major, n by n; only its values are read).
 * Householder reduction to a tridiagonal matrix, then the implicit QL method: the EISPACK routines tred2 and tql2.
 * Time grows with n cubed (about 1 s at n = 600), memory with n squared.
 */
export function symmetricEigen(matrix: ArrayLike<number>, n: number): SymmetricEigen {
    if (!Number.isSafeInteger(n) || n < 0 || matrix.length !== n * n) {
        throw new RangeError("A symmetric matrix needs n * n entries");
    }

    const scale = magnitude(matrix);
    const v = Float64Array.from(matrix, (value) => value / scale);
    const d = new Float64Array(n);
    const e = new Float64Array(n);
    if (n === 0) {
        return { values: d, vectors: v };
    }

    tridiagonalise(v, d, e, n);
    diagonalise(v, d, e, n);
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => d[a]! - d[b]!);
    const values = new Float64Array(n);
    const vectors = new Float64Array(n * n);
    for (const [to, from] of order.entries()) {
        values[to] = d[from]! * scale;
        for (let i = 0; i < n; i++) {
            vectors[i * n + to] = v[i * n + from]!;
        }
    }

    return { values, vectors };
}

/** The exponent of the largest finite double. The logarithm of an entry just under the next power rounds up to that one. */
const MOST_EXPONENT = 1023;

/**
 * The power of two at or under the largest entry. Entries divided by it stay near 1, so no product on the way overflows,
 * and a power of two costs no digits. 1 for a matrix of zeros or one with an entry that is not finite.
 */
function magnitude(matrix: ArrayLike<number>): number {
    let largest = 0;
    for (let i = 0; i < matrix.length; i++) {
        largest = Math.max(largest, Math.abs(matrix[i]!));
    }

    return largest > 0 && Number.isFinite(largest) ? 2 ** Math.min(MOST_EXPONENT, Math.floor(Math.log2(largest))) : 1;
}

function tridiagonalise(v: Float64Array, d: Float64Array, e: Float64Array, n: number): void {
    for (let j = 0; j < n; j++) {
        d[j] = v[(n - 1) * n + j]!;
    }

    for (let i = n - 1; i > 0; i--) {
        let scale = 0;
        let h = 0;
        for (let k = 0; k < i; k++) {
            scale += Math.abs(d[k]!);
        }

        if (scale === 0) {
            e[i] = d[i - 1]!;
            for (let j = 0; j < i; j++) {
                d[j] = v[(i - 1) * n + j]!;
                v[i * n + j] = 0;
                v[j * n + i] = 0;
            }
        } else {
            for (let k = 0; k < i; k++) {
                d[k]! /= scale;
                h += d[k]! * d[k]!;
            }

            let f = d[i - 1]!;
            let g = f > 0 ? -Math.sqrt(h) : Math.sqrt(h);
            e[i] = scale * g;
            h -= f * g;
            d[i - 1] = f - g;
            e.fill(0, 0, i);
            for (let j = 0; j < i; j++) {
                f = d[j]!;
                v[j * n + i] = f;
                g = e[j]! + v[j * n + j]! * f;
                for (let k = j + 1; k < i; k++) {
                    g += v[k * n + j]! * d[k]!;
                    e[k]! += v[k * n + j]! * f;
                }

                e[j] = g;
            }

            f = 0;
            for (let j = 0; j < i; j++) {
                e[j]! /= h;
                f += e[j]! * d[j]!;
            }

            const hh = f / (h + h);
            for (let j = 0; j < i; j++) {
                e[j]! -= hh * d[j]!;
            }

            for (let j = 0; j < i; j++) {
                f = d[j]!;
                g = e[j]!;
                for (let k = j; k < i; k++) {
                    v[k * n + j]! -= f * e[k]! + g * d[k]!;
                }

                d[j] = v[(i - 1) * n + j]!;
                v[i * n + j] = 0;
            }
        }

        d[i] = h;
    }

    for (let i = 0; i < n - 1; i++) {
        v[(n - 1) * n + i] = v[i * n + i]!;
        v[i * n + i] = 1;
        const h = d[i + 1]!;
        if (h !== 0) {
            for (let k = 0; k <= i; k++) {
                d[k] = v[k * n + i + 1]! / h;
            }

            for (let j = 0; j <= i; j++) {
                let g = 0;
                for (let k = 0; k <= i; k++) {
                    g += v[k * n + i + 1]! * v[k * n + j]!;
                }

                for (let k = 0; k <= i; k++) {
                    v[k * n + j]! -= g * d[k]!;
                }
            }
        }

        for (let k = 0; k <= i; k++) {
            v[k * n + i + 1] = 0;
        }
    }

    for (let j = 0; j < n; j++) {
        d[j] = v[(n - 1) * n + j]!;
        v[(n - 1) * n + j] = 0;
    }

    v[(n - 1) * n + n - 1] = 1;
    e[0] = 0;
}

function diagonalise(v: Float64Array, d: Float64Array, e: Float64Array, n: number): void {
    for (let i = 1; i < n; i++) {
        e[i - 1] = e[i]!;
    }

    e[n - 1] = 0;
    let f = 0;
    let largest = 0;
    for (let l = 0; l < n; l++) {
        largest = Math.max(largest, Math.abs(d[l]!) + Math.abs(e[l]!));
        const negligible = Number.EPSILON * largest;
        let m = l;
        while (m < n - 1 && Math.abs(e[m]!) > negligible) {
            m++;
        }

        if (m > l) {
            do {
                let g = d[l]!;
                let p = (d[l + 1]! - g) / (2 * e[l]!);
                let r = p < 0 ? -Math.hypot(p, 1) : Math.hypot(p, 1);
                d[l] = e[l]! / (p + r);
                d[l + 1] = e[l]! * (p + r);
                const next = d[l + 1]!;
                let h = g - d[l]!;
                for (let i = l + 2; i < n; i++) {
                    d[i]! -= h;
                }

                f += h;
                p = d[m]!;
                let c = 1;
                let c2 = 1;
                let c3 = 1;
                const below = e[l + 1]!;
                let s = 0;
                let s2 = 0;
                for (let i = m - 1; i >= l; i--) {
                    c3 = c2;
                    c2 = c;
                    s2 = s;
                    g = c * e[i]!;
                    h = c * p;
                    r = Math.hypot(p, e[i]!);
                    e[i + 1] = s * r;
                    s = e[i]! / r;
                    c = p / r;
                    p = c * d[i]! - s * g;
                    d[i + 1] = h + s * (c * g + s * d[i]!);
                    for (let k = 0; k < n; k++) {
                        const at = k * n + i;
                        h = v[at + 1]!;
                        v[at + 1] = s * v[at]! + c * h;
                        v[at] = c * v[at]! - s * h;
                    }
                }

                p = (-s * s2 * c3 * below * e[l]!) / next;
                e[l] = s * p;
                d[l] = c * p;
            } while (Math.abs(e[l]!) > negligible);
        }

        d[l] = d[l]! + f;
        e[l] = 0;
    }
}
