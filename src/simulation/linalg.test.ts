import { describe, expect, it } from 'vitest';
import { nullSpace, reducedRowEchelon, symmetricEigen, symmetricEigenQL } from './linalg';

/** Deterministic pseudo-random numbers in [-1, 1). */
function makeRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return (state / 4294967296) * 2 - 1;
  };
}

function randomSymmetric(n: number, seed: number): Float64Array {
  const random = makeRandom(seed);
  const m = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const v = random();
      m[i * n + j] = v;
      m[j * n + i] = v;
    }
  }
  return m;
}

/** Largest component of A v - lambda v over all eigenpairs. */
function worstResidual(matrix: Float64Array, n: number, values: Float64Array, vectors: Float64Array[]): number {
  let worst = 0;
  for (let e = 0; e < n; e++) {
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < n; j++) sum += matrix[i * n + j] * vectors[e][j];
      worst = Math.max(worst, Math.abs(sum - values[e] * vectors[e][i]));
    }
  }
  return worst;
}

describe('symmetric eigen solvers', () => {
  it('Jacobi returns ascending eigenvalues with matching eigenvectors', () => {
    // [[2,1],[1,2]] has eigenvalues 1 and 3
    const { values, vectors } = symmetricEigen(Float64Array.from([2, 1, 1, 2]), 2);
    expect(values[0]).toBeCloseTo(1);
    expect(values[1]).toBeCloseTo(3);
    expect(Math.abs(vectors[1][0])).toBeCloseTo(Math.SQRT1_2);
    expect(vectors[1][0] * vectors[1][1]).toBeGreaterThan(0);
  });

  it('QL agrees with Jacobi on a random 40 x 40 matrix', () => {
    const n = 40;
    const matrix = randomSymmetric(n, 12345);
    const jacobi = symmetricEigen(matrix, n);
    const ql = symmetricEigenQL(matrix, n);
    for (let i = 0; i < n; i++) expect(ql.values[i]).toBeCloseTo(jacobi.values[i], 9);
    expect(worstResidual(matrix, n, ql.values, ql.vectors)).toBeLessThan(1e-10);
  });

  it('QL handles a matrix with a repeated zero eigenvalue', () => {
    // Rank-1 matrix u u^T: one eigenvalue |u|^2, the rest zero
    const u = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
    const n = u.length;
    const matrix = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) matrix[i * n + j] = u[i] * u[j];
    const { values, vectors } = symmetricEigenQL(matrix, n);
    expect(values[n - 1]).toBeCloseTo(u.reduce((s, x) => s + x * x, 0), 6);
    for (let i = 0; i < n - 1; i++) expect(Math.abs(values[i])).toBeLessThan(1e-9);
    expect(worstResidual(matrix, n, values, vectors)).toBeLessThan(1e-9);
  });
});

describe('nullSpace', () => {
  it('finds the free direction of x = y, z = 0', () => {
    const { basis } = nullSpace(
      [
        { cols: [0, 1], vals: [1, -1] },
        { cols: [2], vals: [1] },
      ],
      3,
      1e-6
    );
    expect(basis).toHaveLength(1);
    expect(Math.abs(basis[0][0])).toBeCloseTo(Math.SQRT1_2);
    expect(basis[0][0]).toBeCloseTo(basis[0][1]);
    expect(basis[0][2]).toBeCloseTo(0);
  });

  it('treats a nearly redundant constraint as redundant below the tolerance', () => {
    const rows = [
      { cols: [0], vals: [1] },
      { cols: [0, 1], vals: [1, 0.001] },
    ];
    expect(nullSpace(rows, 2, 0.01).basis).toHaveLength(1);
    expect(nullSpace(rows, 2, 1e-5).basis).toHaveLength(0);
  });
});

describe('reducedRowEchelon', () => {
  it('separates two independent motions mixed by the eigen solver', () => {
    const mixed = [Float64Array.from([1, 0, 1, 0]), Float64Array.from([1, 0, -1, 0])];
    const rows = reducedRowEchelon(mixed);
    expect(Array.from(rows[0])).toEqual([1, 0, 0, 0]);
    expect(Array.from(rows[1])).toEqual([0, 0, 1, 0]);
  });
});
