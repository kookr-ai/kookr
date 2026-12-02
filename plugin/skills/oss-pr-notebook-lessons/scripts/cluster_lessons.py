#!/usr/bin/env python3
"""Group similar lessons across repositories (step 2 of the distill phase).

usage: cluster_lessons.py --run-dir <dir> [--min-repos 3] [--threshold 1.0]

Reads <runDir>/distill/corpus.jsonl and writes <runDir>/distill/clusters.txt: the groups of lessons that
look alike and come from at least --min-repos different repositories, largest spread first. The cluster
reader of the distill workflow reads that file.

Clustering is used only to GROUP AND COUNT. It cannot abstract: lessons that state one idea in different
words often land in different clusters, and that is fine because the reader agents do the abstraction.
That is why plain TF-IDF word statistics (reduced with SVD) are good enough, and why the script falls back
to them when the sentence-transformers package or its model is unavailable offline. If scikit-learn itself
is missing, the script writes an empty clusters.txt, prints a note and exits 0; the workflow then skips the
cluster reader and the ecosystem readers still run.

--threshold is the distance cut for agglomerative clustering on unit-length vectors: lower gives more,
tighter clusters; 1.0 worked for about 1,700 lessons.
"""
import argparse, collections, json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nbcommon import expand

ap = argparse.ArgumentParser()
ap.add_argument('--run-dir', required=True)
ap.add_argument('--min-repos', type=int, default=3)
ap.add_argument('--threshold', type=float, default=1.0)
a = ap.parse_args()
OUT = os.path.join(expand(a.run_dir), 'distill')
CL = os.path.join(OUT, 'clusters.txt')
rows = [json.loads(l) for l in open(os.path.join(OUT, 'corpus.jsonl')) if l.strip()]

try:
    import numpy  # noqa: F401
    from sklearn.cluster import AgglomerativeClustering
    from sklearn.decomposition import TruncatedSVD
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.preprocessing import normalize
except ImportError as e:
    open(CL, 'w').close()
    print(f'NOTE: scikit-learn is not installed ({e}); wrote an empty clusters.txt, so the cluster reader is skipped. '
          'Install it with `pip install scikit-learn` and re-run to enable cluster reading.')
    sys.exit(0)

if len(rows) < 2:
    open(CL, 'w').close()
    print('NOTE: fewer than 2 lessons; wrote an empty clusters.txt')
    sys.exit(0)
texts = [r['text'] for r in rows]


def embed(texts):
    try:
        os.environ['HF_HUB_OFFLINE'] = '1'  # never download a model in the middle of a run
        from sentence_transformers import SentenceTransformer
        m = SentenceTransformer('all-MiniLM-L6-v2')
        return m.encode(texts, normalize_embeddings=True, show_progress_bar=False), 'MiniLM'
    except Exception as e:  # missing package, missing offline model, no GPU: any of them means fall back
        why = str(e)[:60]
    for min_df in (2, 1):  # min_df=2 drops one-off words; a tiny corpus may have none left, then keep them
        try:
            tf = TfidfVectorizer(sublinear_tf=True, stop_words='english', ngram_range=(1, 2), min_df=min_df).fit_transform(texts)
            break
        except ValueError:
            tf = None
    if tf is None or tf.shape[1] < 2:
        raise SystemExit('cannot vectorise the lessons (empty vocabulary)')
    k = max(1, min(200, tf.shape[1] - 1, tf.shape[0] - 1))
    return normalize(TruncatedSVD(k, random_state=0).fit_transform(tf)), f'tfidf-svd ({why})'


X, how = embed(texts)
keep = []
for th in sorted({0.9, a.threshold, 1.1}):
    lab = AgglomerativeClustering(n_clusters=None, distance_threshold=th, linkage='average', metric='euclidean').fit_predict(X)
    cl = collections.defaultdict(list)
    for i, l in enumerate(lab):
        cl[l].append(i)
    good = [v for v in cl.values() if len({rows[i]['repo'] for i in v}) >= a.min_repos]
    print(f'{how} threshold {th}: {len(cl)} clusters, {len(good)} span >= {a.min_repos} repos, {sum(map(len, good))} lessons covered')
    if th == a.threshold:
        keep = good
keep.sort(key=lambda v: -len({rows[i]['repo'] for i in v}))
out = []
for k, v in enumerate(keep):
    repos = {rows[i]['repo'] for i in v}
    ecos = collections.Counter(rows[i]['eco'] for i in v if rows[i]['eco'] != 'pool')
    out.append(f'## cluster C{k} - {len(v)} lessons, {len(repos)} repos, ecosystems {dict(ecos)}')
    out += [f"{rows[i]['uid']} | {rows[i]['repo']} | {rows[i]['text']}" for i in v]
    out.append('')
open(CL, 'w').write('\n'.join(out))
print(f'clusters: {len(keep)} written to {CL}')
