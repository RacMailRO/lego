/**
 * Small dense linear algebra used by the mobility analysis. Sizes are a few hundred
 * unknowns at most (6 per moving rigid body of one connected mechanism).
 */

export interface SparseRow {
  cols: number[];
  vals: number[];
}

export interface EigenResult {
  /** Eigenvalues, ascending. */
  values: Float64Array;
  /** Eigenvectors as rows, in the same order: vectors[i] belongs to values[i]. */
  vectors: Float64Array[];
}

/**
 * Eigen-decomposition of a symmetric matrix (row-major, n x n) by cyclic Jacobi rotations.
 * Slow for large n but unconditionally stable, which matters more here than speed.
 */
export function symmetricEigen(matrix: Float64Array, n: number): EigenResult {
  const a = Float64Array.from(matrix);
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;

  for (let sweep = 0; sweep < 80; sweep++) {
    let off = 0;
    let diag = 0;
    for (let i = 0; i < n; i++) {
      diag += a[i * n + i] * a[i * n + i];
      for (let j = i + 1; j < n; j++) off += a[i * n + j] * a[i * n + j];
    }
    if (off <= 1e-22 * (diag + 1e-300)) break;

    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const app = a[p * n + p];
        const aqq = a[q * n + q];
        const theta = (aqq - app) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;

        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p];
          const akq = a[k * n + q];
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k];
          const aqk = a[q * n + k];
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p];
          const vkq = v[k * n + q];
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => a[x * n + x] - a[y * n + y]);
  return {
    values: Float64Array.from(order.map((i) => a[i * n + i])),
    vectors: order.map((i) => {
      const vec = new Float64Array(n);
      for (let k = 0; k < n; k++) vec[k] = v[k * n + i];
      return vec;
    }),
  };
}

/**
 * Eigen-decomposition of a symmetric matrix by Householder tridiagonalisation followed by
 * implicit QL iterations (the classic EISPACK tred2 / tql2 pair). About an order of magnitude
 * faster than Jacobi for a few hundred unknowns.
 */
export function symmetricEigenQL(matrix: Float64Array, n: number): EigenResult {
  const V = Float64Array.from(matrix);
  const d = new Float64Array(n);
  const e = new Float64Array(n);
  const at = (i: number, j: number) => i * n + j;

  // --- Householder reduction to tridiagonal form ---
  for (let j = 0; j < n; j++) d[j] = V[at(n - 1, j)];
  for (let i = n - 1; i > 0; i--) {
    let scale = 0;
    let h = 0;
    for (let k = 0; k < i; k++) scale += Math.abs(d[k]);
    if (scale === 0) {
      e[i] = d[i - 1];
      for (let j = 0; j < i; j++) {
        d[j] = V[at(i - 1, j)];
        V[at(i, j)] = 0;
        V[at(j, i)] = 0;
      }
    } else {
      for (let k = 0; k < i; k++) {
        d[k] /= scale;
        h += d[k] * d[k];
      }
      let f = d[i - 1];
      let g = Math.sqrt(h);
      if (f > 0) g = -g;
      e[i] = scale * g;
      h -= f * g;
      d[i - 1] = f - g;
      for (let j = 0; j < i; j++) e[j] = 0;
      for (let j = 0; j < i; j++) {
        f = d[j];
        V[at(j, i)] = f;
        g = e[j] + V[at(j, j)] * f;
        for (let k = j + 1; k <= i - 1; k++) {
          g += V[at(k, j)] * d[k];
          e[k] += V[at(k, j)] * f;
        }
        e[j] = g;
      }
      f = 0;
      for (let j = 0; j < i; j++) {
        e[j] /= h;
        f += e[j] * d[j];
      }
      const hh = f / (h + h);
      for (let j = 0; j < i; j++) e[j] -= hh * d[j];
      for (let j = 0; j < i; j++) {
        f = d[j];
        g = e[j];
        for (let k = j; k <= i - 1; k++) V[at(k, j)] -= f * e[k] + g * d[k];
        d[j] = V[at(i - 1, j)];
        V[at(i, j)] = 0;
      }
    }
    d[i] = h;
  }
  // Accumulate the transformations
  for (let i = 0; i < n - 1; i++) {
    V[at(n - 1, i)] = V[at(i, i)];
    V[at(i, i)] = 1;
    const h = d[i + 1];
    if (h !== 0) {
      for (let k = 0; k <= i; k++) d[k] = V[at(k, i + 1)] / h;
      for (let j = 0; j <= i; j++) {
        let g = 0;
        for (let k = 0; k <= i; k++) g += V[at(k, i + 1)] * V[at(k, j)];
        for (let k = 0; k <= i; k++) V[at(k, j)] -= g * d[k];
      }
    }
    for (let k = 0; k <= i; k++) V[at(k, i + 1)] = 0;
  }
  for (let j = 0; j < n; j++) {
    d[j] = V[at(n - 1, j)];
    V[at(n - 1, j)] = 0;
  }
  V[at(n - 1, n - 1)] = 1;
  e[0] = 0;

  // --- Implicit QL on the tridiagonal matrix ---
  for (let i = 1; i < n; i++) e[i - 1] = e[i];
  e[n - 1] = 0;
  let f = 0;
  let tst1 = 0;
  const eps = 2 ** -52;
  for (let l = 0; l < n; l++) {
    tst1 = Math.max(tst1, Math.abs(d[l]) + Math.abs(e[l]));
    let m = l;
    while (m < n - 1 && Math.abs(e[m]) > eps * tst1) m++;
    if (m > l) {
      for (let iter = 0; iter < 200; iter++) {
        let g = d[l];
        let p = (d[l + 1] - g) / (2 * e[l]);
        let r = Math.hypot(p, 1);
        if (p < 0) r = -r;
        d[l] = e[l] / (p + r);
        d[l + 1] = e[l] * (p + r);
        const dl1 = d[l + 1];
        let h = g - d[l];
        for (let i = l + 2; i < n; i++) d[i] -= h;
        f += h;

        p = d[m];
        let c = 1;
        let c2 = c;
        let c3 = c;
        const el1 = e[l + 1];
        let s = 0;
        let s2 = 0;
        for (let i = m - 1; i >= l; i--) {
          c3 = c2;
          c2 = c;
          s2 = s;
          g = c * e[i];
          h = c * p;
          r = Math.hypot(p, e[i]);
          e[i + 1] = s * r;
          s = e[i] / r;
          c = p / r;
          p = c * d[i] - s * g;
          d[i + 1] = h + s * (c * g + s * d[i]);
          for (let k = 0; k < n; k++) {
            h = V[at(k, i + 1)];
            V[at(k, i + 1)] = s * V[at(k, i)] + c * h;
            V[at(k, i)] = c * V[at(k, i)] - s * h;
          }
        }
        p = (-s * s2 * c3 * el1 * e[l]) / dl1;
        e[l] = s * p;
        d[l] = c * p;
        if (Math.abs(e[l]) <= eps * tst1) break;
      }
    }
    d[l] += f;
    e[l] = 0;
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => d[x] - d[y]);
  return {
    values: Float64Array.from(order.map((i) => d[i])),
    vectors: order.map((i) => {
      const vec = new Float64Array(n);
      for (let k = 0; k < n; k++) vec[k] = V[at(k, i)];
      return vec;
    }),
  };
}

export interface NullSpaceResult {
  /** Orthonormal basis of the (numerical) null space. */
  basis: Float64Array[];
  /** All singular values of the constraint matrix, ascending. */
  singularValues: number[];
}

/**
 * Null space of a sparse constraint matrix with `nCols` unknowns: every direction whose
 * singular value is below `tolerance`. Uses the eigenvectors of J^T J, so a slightly
 * misaligned redundant constraint (singular value ~ the misalignment) does not remove
 * a real degree of freedom.
 */
export function nullSpace(rows: SparseRow[], nCols: number, tolerance: number): NullSpaceResult {
  if (nCols === 0) return { basis: [], singularValues: [] };
  const gram = new Float64Array(nCols * nCols);
  for (const row of rows) {
    for (let i = 0; i < row.cols.length; i++) {
      for (let j = 0; j < row.cols.length; j++) {
        gram[row.cols[i] * nCols + row.cols[j]] += row.vals[i] * row.vals[j];
      }
    }
  }
  // Jacobi for tiny systems (the pairwise rigidity tests), QL for everything else
  const { values, vectors } = nCols <= 12 ? symmetricEigen(gram, nCols) : symmetricEigenQL(gram, nCols);
  const singularValues = Array.from(values, (lambda) => Math.sqrt(Math.max(lambda, 0)));
  return {
    basis: vectors.filter((_, i) => singularValues[i] < tolerance),
    singularValues,
  };
}

/**
 * Reduced row echelon form of a set of vectors (another basis of the same space).
 * Pivots are taken left to right, so unknowns listed first become the "drivers" and
 * independent sub-mechanisms end up in separate vectors.
 */
export function reducedRowEchelon(vectors: Float64Array[], pivotThreshold = 0.02): Float64Array[] {
  const rows = vectors.map((v) => Float64Array.from(v));
  if (rows.length === 0) return rows;
  const n = rows[0].length;
  let next = 0;

  for (let col = 0; col < n && next < rows.length; col++) {
    let best = -1;
    let bestAbs = pivotThreshold;
    for (let r = next; r < rows.length; r++) {
      const abs = Math.abs(rows[r][col]);
      if (abs > bestAbs) {
        bestAbs = abs;
        best = r;
      }
    }
    if (best < 0) continue;
    [rows[next], rows[best]] = [rows[best], rows[next]];
    const pivotRow = rows[next];
    const inv = 1 / pivotRow[col];
    for (let k = 0; k < n; k++) pivotRow[k] *= inv;
    for (let r = 0; r < rows.length; r++) {
      if (r === next) continue;
      const factor = rows[r][col];
      if (factor === 0) continue;
      for (let k = 0; k < n; k++) rows[r][k] -= factor * pivotRow[k];
    }
    next++;
  }
  // Remove the rounding dust left by the eliminations
  for (const row of rows) {
    for (let k = 0; k < n; k++) if (Math.abs(row[k]) < 1e-9) row[k] = 0;
  }
  return rows;
}

/** Inverse of a small square matrix by Gauss-Jordan elimination; null when it is singular. */
export function invertMatrix(matrix: number[][]): number[][] | null {
  const n = matrix.length;
  const a = matrix.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const inv = 1 / a[col][col];
    for (let c = 0; c < 2 * n; c++) a[col][c] *= inv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      for (let c = 0; c < 2 * n; c++) a[r][c] -= factor * a[col][c];
    }
  }
  return a.map((row) => row.slice(n));
}
