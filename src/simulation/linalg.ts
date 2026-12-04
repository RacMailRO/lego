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

const SPARSE_NULL_SPACE_THRESHOLD = 180;

function orthonormalizeDoubleMGS(
  vec: Float64Array,
  basisA: Float64Array[],
  basisB?: Float64Array[],
  limitB?: number,
): number {
  const n = vec.length;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < basisA.length; i++) {
      const b = basisA[i];
      let dot = 0;
      for (let k = 0; k < n; k++) dot += vec[k] * b[k];
      if (dot !== 0) {
        for (let k = 0; k < n; k++) vec[k] -= dot * b[k];
      }
    }
    if (basisB) {
      const bLen = limitB ?? basisB.length;
      for (let i = 0; i < bLen; i++) {
        const b = basisB[i];
        let dot = 0;
        for (let k = 0; k < n; k++) dot += vec[k] * b[k];
        if (dot !== 0) {
          for (let k = 0; k < n; k++) vec[k] -= dot * b[k];
        }
      }
    }
  }
  let normSq = 0;
  for (let k = 0; k < n; k++) normSq += vec[k] * vec[k];
  const norm = Math.sqrt(normSq);
  if (norm > 1e-10) {
    const inv = 1 / norm;
    for (let k = 0; k < n; k++) vec[k] *= inv;
  }
  return norm;
}

/**
 * Deterministic Reverse Cuthill-McKee ordering for symmetric column graph of `rows`,
 * then skyline Cholesky shift-invert subspace iteration + exact Rayleigh-Ritz on J^T J.
 * Keeps memory and runtime linear-bandwidth instead of allocating O(nCols^2) dense Gram matrices.
 */
export function sparseNullSpace(rows: SparseRow[], nCols: number, tolerance: number): NullSpaceResult {
  if (nCols === 0) return { basis: [], singularValues: [] };

  // 1. Build column adjacency and compute deterministic RCM permutation
  const adjSets: Array<Set<number>> = Array.from({ length: nCols }, () => new Set<number>());
  for (const row of rows) {
    const rc = row.cols;
    for (let i = 0; i < rc.length; i++) {
      const ci = rc[i];
      for (let j = i + 1; j < rc.length; j++) {
        const cj = rc[j];
        if (ci !== cj) {
          adjSets[ci].add(cj);
          adjSets[cj].add(ci);
        }
      }
    }
  }
  const deg = new Int32Array(nCols);
  for (let i = 0; i < nCols; i++) deg[i] = adjSets[i].size;
  const adj: number[][] = Array.from({ length: nCols }, (_, i) =>
    Array.from(adjSets[i]).sort((a, b) => deg[a] - deg[b] || a - b),
  );

  const visited = new Uint8Array(nCols);
  const cmOrder: number[] = [];
  while (cmOrder.length < nCols) {
    let seed = -1;
    let seedDeg = Infinity;
    for (let i = 0; i < nCols; i++) {
      if (visited[i]) continue;
      if (deg[i] < seedDeg) {
        seedDeg = deg[i];
        seed = i;
        if (seedDeg === 0) break;
      }
    }
    if (seed < 0) break;
    const compQueue = [seed];
    visited[seed] = 1;
    for (let q = 0; q < compQueue.length; q++) {
      const cur = compQueue[q];
      for (const nb of adj[cur]) {
        if (!visited[nb]) {
          visited[nb] = 1;
          compQueue.push(nb);
        }
      }
    }
    for (let q = compQueue.length - 1; q >= 0; q--) {
      cmOrder.push(compQueue[q]);
    }
  }

  const perm = Int32Array.from(cmOrder); // perm[newIdx] = oldCol
  const invPerm = new Int32Array(nCols);
  for (let i = 0; i < nCols; i++) invPerm[perm[i]] = i;

  const pRows: SparseRow[] = rows.map((row) => ({
    cols: row.cols.map((c) => invPerm[c]),
    vals: row.vals,
  }));

  // 2. Build lower-triangle skyline profile of G_sigma = P (J^T J + sigma I) P^T
  const colStart = new Int32Array(nCols);
  for (let i = 0; i < nCols; i++) colStart[i] = i;
  for (const row of pRows) {
    let minC = nCols;
    for (let i = 0; i < row.cols.length; i++) {
      if (row.cols[i] < minC) minC = row.cols[i];
    }
    for (let i = 0; i < row.cols.length; i++) {
      const c = row.cols[i];
      if (minC < colStart[c]) colStart[c] = minC;
    }
  }

  const diagIdx = new Int32Array(nCols);
  let totalEnv = 0;
  for (let i = 0; i < nCols; i++) {
    totalEnv += i - colStart[i] + 1;
    diagIdx[i] = totalEnv - 1;
  }

  const profile = new Float64Array(totalEnv);
  for (const row of pRows) {
    const rc = row.cols;
    const rv = row.vals;
    for (let a = 0; a < rc.length; a++) {
      const pa = rc[a];
      const va = rv[a];
      const rowBase = diagIdx[pa] - pa;
      for (let b = 0; b < rc.length; b++) {
        const pb = rc[b];
        if (pb <= pa) {
          profile[rowBase + pb] += va * rv[b];
        }
      }
    }
  }

  const tolSq = tolerance * tolerance;
  const sigma = Math.max(1e-9, Math.min(1e-5, tolSq * 1e-2));
  for (let i = 0; i < nCols; i++) {
    profile[diagIdx[i]] += sigma;
  }

  // In-place skyline Cholesky factorization G_sigma = L L^T
  for (let i = 0; i < nCols; i++) {
    const startI = colStart[i];
    const rowIBase = diagIdx[i] - i;
    for (let j = startI; j <= i; j++) {
      const rowJBase = diagIdx[j] - j;
      const startJ = colStart[j];
      const kStart = startI > startJ ? startI : startJ;
      let sum = profile[rowIBase + j];
      for (let k = kStart; k < j; k++) {
        sum -= profile[rowIBase + k] * profile[rowJBase + k];
      }
      if (j < i) {
        profile[rowIBase + j] = sum / profile[rowJBase + j];
      } else {
        profile[rowIBase + i] = Math.sqrt(sum > 1e-18 ? sum : 1e-18);
      }
    }
  }

  const solveSkyline = (rhs: Float64Array, out: Float64Array): void => {
    for (let i = 0; i < nCols; i++) {
      const startI = colStart[i];
      const rowIBase = diagIdx[i] - i;
      let sum = rhs[i];
      for (let k = startI; k < i; k++) sum -= profile[rowIBase + k] * out[k];
      out[i] = sum / profile[rowIBase + i];
    }
    for (let m = nCols - 1; m >= 0; m--) {
      const startM = colStart[m];
      const rowMBase = diagIdx[m] - m;
      const xm = (out[m] /= profile[rowMBase + m]);
      for (let k = startM; k < m; k++) out[k] -= profile[rowMBase + k] * xm;
    }
  };

  const sparseJNorm = (v: Float64Array): number => {
    let sumSq = 0;
    for (const row of pRows) {
      let s = 0;
      const rc = row.cols;
      const rv = row.vals;
      for (let k = 0; k < rc.length; k++) s += rv[k] * v[rc[k]];
      sumSq += s * s;
    }
    return Math.sqrt(sumSq);
  };

  const basisU: Float64Array[] = [];
  const basisSvs: number[] = [];
  let minKept = Infinity;
  let seedCounter = 0;
  const CHUNK_SIZE = 16;
  const SHIFT_INVERT_STEPS = 5;
  const tmpSolve = new Float64Array(nCols);
  const yScratch = new Float64Array(CHUNK_SIZE);
  const H = new Float64Array(CHUNK_SIZE * CHUNK_SIZE);

  const makeSeedVector = (seedIdx: number): Float64Array => {
    const v = new Float64Array(nCols);
    for (let i = 0; i < nCols; i++) {
      const origCol = perm[i];
      v[i] =
        Math.cos(0.6180339887 * (origCol + 1) * (seedIdx + 1) + seedIdx * 0.37) +
        0.5 * Math.sin(1.3247179572 * (origCol + 1) + seedIdx * 1.13);
    }
    return v;
  };

  // 3. Multi-chunk deflated shift-invert subspace iteration + exact Rayleigh-Ritz
  while (basisU.length < nCols) {
    const targetM = Math.min(CHUNK_SIZE, nCols - basisU.length);
    const W: Float64Array[] = [];
    let guard = 0;
    while (W.length < targetM && guard < targetM * 4) {
      guard++;
      const s = makeSeedVector(seedCounter++);
      const norm = orthonormalizeDoubleMGS(s, basisU, W);
      if (norm > 1e-10) W.push(s);
    }
    if (W.length === 0) break;
    const m = W.length;

    for (let it = 0; it < SHIFT_INVERT_STEPS; it++) {
      for (let b = 0; b < m; b++) {
        solveSkyline(W[b], tmpSolve);
        W[b].set(tmpSolve);
        const norm = orthonormalizeDoubleMGS(W[b], basisU, W, b);
        if (norm <= 1e-10) {
          // Rare exact breakdown: replace with fresh orthogonal direction
          const repl = makeSeedVector(seedCounter++);
          const rNorm = orthonormalizeDoubleMGS(repl, basisU, W, b);
          if (rNorm > 1e-10) {
            solveSkyline(repl, tmpSolve);
            W[b].set(tmpSolve);
            orthonormalizeDoubleMGS(W[b], basisU, W, b);
          }
        }
      }
    }

    // Form exact m x m Rayleigh-Ritz matrix H = (J W)^T (J W)
    const HSize = m * m;
    for (let i = 0; i < HSize; i++) H[i] = 0;
    for (const row of pRows) {
      for (let b = 0; b < m; b++) yScratch[b] = 0;
      const rc = row.cols;
      const rv = row.vals;
      for (let k = 0; k < rc.length; k++) {
        const col = rc[k];
        const val = rv[k];
        for (let b = 0; b < m; b++) yScratch[b] += val * W[b][col];
      }
      for (let a = 0; a < m; a++) {
        const ya = yScratch[a];
        if (ya === 0) continue;
        for (let b = a; b < m; b++) {
          H[a * m + b] += ya * yScratch[b];
        }
      }
    }
    for (let a = 0; a < m; a++) {
      for (let b = a + 1; b < m; b++) {
        H[b * m + a] = H[a * m + b];
      }
    }

    const hSub = m === CHUNK_SIZE ? H : H.subarray(0, m * m);
    const eig = m <= 12 ? symmetricEigen(hSub, m) : symmetricEigenQL(hSub, m);

    let added = 0;
    for (let e = 0; e < m; e++) {
      const ev = eig.vectors[e];
      const ritz = new Float64Array(nCols);
      for (let b = 0; b < m; b++) {
        const c = ev[b];
        if (c === 0) continue;
        const wb = W[b];
        for (let i = 0; i < nCols; i++) ritz[i] += c * wb[i];
      }
      const sv = sparseJNorm(ritz);
      if (sv < tolerance) {
        const norm = orthonormalizeDoubleMGS(ritz, basisU);
        if (norm > 0.5) {
          const exactSv = sparseJNorm(ritz);
          if (exactSv < tolerance) {
            basisU.push(ritz);
            basisSvs.push(exactSv);
            added++;
          } else if (exactSv < minKept) {
            minKept = exactSv;
          }
        }
      } else if (sv < minKept) {
        minKept = sv;
      }
    }
    if (added === 0) break;
  }

  // 4. Unpermute back to original column order, canonicalize signs, sort ascending
  const paired = basisU.map((u, idx) => {
    const orig = new Float64Array(nCols);
    for (let i = 0; i < nCols; i++) orig[perm[i]] = u[i];
    for (let k = 0; k < nCols; k++) {
      if (Math.abs(orig[k]) > 1e-6) {
        if (orig[k] < 0) {
          for (let j = 0; j < nCols; j++) orig[j] = -orig[j];
        }
        break;
      }
    }
    return { vec: orig, sv: basisSvs[idx] };
  });
  paired.sort((a, b) => a.sv - b.sv);

  const singularValues = paired.map((p) => p.sv);
  if (minKept < Infinity) singularValues.push(minKept);

  return {
    basis: paired.map((p) => p.vec),
    singularValues,
  };
}

/**
 * Null space of a sparse constraint matrix with `nCols` unknowns: every direction whose
 * singular value is below `tolerance`. Uses the eigenvectors of J^T J, so a slightly
 * misaligned redundant constraint (singular value ~ the misalignment) does not remove
 * a real degree of freedom.
 */
export function nullSpace(rows: SparseRow[], nCols: number, tolerance: number): NullSpaceResult {
  if (nCols === 0) return { basis: [], singularValues: [] };
  if (nCols > SPARSE_NULL_SPACE_THRESHOLD) {
    return sparseNullSpace(rows, nCols, tolerance);
  }
  const gram = new Float64Array(nCols * nCols);
  for (const row of rows) {
    for (let i = 0; i < row.cols.length; i++) {
      for (let j = 0; j < row.cols.length; j++) {
        gram[row.cols[i] * nCols + row.cols[j]] += row.vals[i] * row.vals[j];
      }
    }
  }
  // Jacobi for tiny systems (the pairwise rigidity tests), QL for medium systems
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
