// clonesize.c — APFS clone-aware directory sizing (parallel, getattrlistbulk).
//
// Measures the REAL on-disk footprint of a tree full of APFS clonefiles
// (e.g. bun's clonefile(2) node_modules shared across git worktrees), which
// plain `du` massively overcounts because every clone reports its full size
// in st_blocks even though they share physical blocks.
//
// Method (two facts do the heavy lifting):
//   1. A single parallel getattrlistbulk pass yields, per file and WITHOUT
//      opening it: allocated size (== st_blocks*512), logical size, and
//      ATTR_CMNEXT_PRIVATESIZE (bytes the file shares with NOTHING volume-wide).
//   2. If privatesize == allocsize the file is FULLY PRIVATE: its blocks are
//      exclusive, so its extents can never merge with any other file's — we
//      count `alloc` as unique WITHOUT opening it. Only files that share some
//      blocks (private < alloc) are opened and extent-scanned via
//      fcntl(fd, F_LOG2PHYS_EXT). On a typical tree ~60% of files are fully
//      private, so we skip ~60% of the open()+fcntl()+close() syscalls that
//      dominated the old "open every file" design.
//
// The extent scan collects (device_offset, length) ranges across the shared
// files, sorts, and merges overlapping ranges; merged total = unique physical
// bytes contributed by shared blocks. unique = private_bytes + unique_shared.
//
// Build (binary):  clang -O2 -pthread -o clonesize clonesize.c
// Build (dylib):   clang -O2 -pthread -dynamiclib -o libclonesize.dylib clonesize.c
//   (cc is aliased to `claude` on this machine — always use clang.)

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <pthread.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/attr.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/resource.h>
#include <sys/vnode.h>
#include <sys/xattr.h>
#include <time.h>
#include <mach/mach.h>

// fcntl.h already provides `struct log2phys` and F_LOG2PHYS_EXT (=65).

// ---------------------------------------------------------------------------
// Config (set by main() argv or by the exported clonesize_run_json())
// ---------------------------------------------------------------------------
static int    g_nthreads   = 0;      // 0 => what --performance decides
static int    g_freeable   = 0;      // sum ATTR_CMNEXT_PRIVATESIZE (now always available; gates output only)
static size_t g_min_blocks = 0;      // skip files with alloc < this (bytes) — 0 = keep all
static double g_clone_pct  = 0.30;   // group "clone-flagged" if >= this frac of its bytes is cross-group shared

// --changed-within: when > 0, only files with st_mtime >= this epoch second are
// accounted (the walk still descends every directory — a fresh file can live in
// an untouched dir). 0 disables the filter.
static uint64_t g_mtime_min = 0;

// APFS allocation block. `alloc` (ATTR_FILE_ALLOCSIZE) is always a multiple of
// this, so rounding extent ranges out to it converts the mapped-byte extent scan
// into an allocated-block one (see merge_pass).
#define BLK 4096ULL

// ---------------------------------------------------------------------------
// Extent cache.
//
// Profiling says 99.8% of a scan is the walk, and inside it each shared file
// costs ~17µs of open()+fcntl(F_LOG2PHYS_EXT)+close() — 8.0s of a 13.8s
// 712k-file scan. Everything else (merge, sort, cluster) is 0.03s.
//
// So the cache stores exactly that: a file's physical extent list, keyed by
// identity that cannot change without the extents changing. A hit on
// (fileid, mtime, datalength, allocsize) means the file was not written since we
// last mapped it, so its extents still are what we recorded — and we skip the
// syscalls entirely. Anything that rewrites a file bumps its mtime; anything
// that changes its length changes dlen/alloc.
//
// Not covered: an in-place rewrite that restores the exact mtime AND size (i.e.
// deliberate `touch -m` forgery), and APFS defragmenting blocks under a file
// without touching its metadata. `--no-cache` exists for both.
// ---------------------------------------------------------------------------
#define CACHE_MAGIC     0x48434143455A4C43ULL   // "CLZECACH"
#define CACHE_VERSION   1u
#define CACHE_MAX_RECS  2000000u                // ~96 MB of records + extents

typedef struct {
    uint64_t magic;
    uint32_t version;
    uint32_t reserved;
    uint64_t fsid;
    uint64_t nrecs;
    uint64_t nexts;
} CacheHeader;

typedef struct {
    uint64_t fileid;
    uint64_t mtime_ns;
    uint64_t dlen;
    uint64_t alloc;
    uint64_t ext_off;      // index into the extent blob
    uint32_t ext_count;
    uint32_t last_seen;    // epoch seconds, for eviction when over CACHE_MAX_RECS
} CacheEnt;

typedef struct { uint64_t dev, len; } CacheExt;

static const char *g_cache_dir = NULL;   // NULL disables the cache entirely
static int         g_cache_read = 1;     // --no-cache: still WRITE, just never READ
static char        g_cache_file[4096];
static uint64_t    g_fsid = 0;

// The mmap'd previous cache (read-only, shared by every worker thread).
static void       *g_cache_map = NULL;
static size_t      g_cache_map_len = 0;
static const CacheEnt *g_cache_ents = NULL;
static const CacheExt *g_cache_exts = NULL;
static uint64_t    g_cache_nents = 0, g_cache_nexts = 0;

/**
 * True when `count` items starting at index `off` fit inside `limit` items.
 *
 * Every bounds check against the cache MUST go through this. `off` and `count`
 * are read straight out of the cache file, so the obvious `off + count > limit`
 * is wrong: the sum wraps a 64-bit unsigned and lands back under `limit`, so the
 * check passes for a range nowhere near inside the mapping. Subtracting from the
 * limit instead is exact for every input, and dividing (rather than multiplying)
 * at the call site keeps byte-sized limits safe the same way.
 */
static inline int range_within(uint64_t off, uint64_t count, uint64_t limit) {
    return off <= limit && count <= limit - off;
}

/** Per-file record of what to write back — one per accounted shared file. */
typedef struct {
    uint64_t fileid, mtime_ns, dlen, alloc;
    size_t   ext_start;    // index into the owning thread's ext array
    uint32_t ext_count;
} CacheRec;

// PROFILE: when the env var PROFILE is set (any value), phase timings go to stderr.
static int    g_profile    = 0;

// --depth N: when >= 0, build a per-directory tree (nodes[] down to depth N). -1 disables.
static int    g_maxdepth   = -1;
static int    g_freeable_tree = 0;   // --freeable-tree: per-node ATTR_CMNEXT_PRIVATESIZE

// ---------------------------------------------------------------------------
// Tree nodes (--depth): every directory from the scan root (depth 0) down to
// g_maxdepth is a node; files/dirs deeper than g_maxdepth roll into their
// depth-g_maxdepth ancestor. Each dir in the walk is visited exactly once, so
// intern_node always appends a fresh node (no dedup needed).
// ---------------------------------------------------------------------------
typedef struct {
    int      parent;      // parent node id (-1 for root)
    int      depth;       // 0 = root
    char    *name;        // basename (root uses the scan-root path)
    uint64_t naive, files, priv;   // rolled up to whole subtree in the post-pass
    uint64_t private_dlen;         // Σ dlen of fully-private files (their MAPPED unique contribution)
    uint64_t private_alloc;        // Σ alloc of fully-private files (their ALLOCATED contribution)
    uint64_t apparent;             // Σ dlen of every accounted file (sparse files count full)
    uint64_t sparse_extra;         // Σ (dlen - alloc) over files where dlen > alloc
    uint64_t sparse_files;         // count of those files
    uint64_t unique_shared;        // unique MAPPED bytes from shared extents (post-pass)
    uint64_t cross;                // mapped bytes shared with dirs OUTSIDE this subtree
    uint64_t unique_shared_alloc;  // same as unique_shared, block-aligned
    uint64_t cross_alloc;          // same as cross, block-aligned
} Node;
static Node  *g_nodes = NULL;
static int    g_nnodes = 0, g_node_cap = 0;
static pthread_mutex_t g_node_mtx = PTHREAD_MUTEX_INITIALIZER;

static int intern_node(int parent, const char *name, int depth) {
    pthread_mutex_lock(&g_node_mtx);
    if (g_nnodes == g_node_cap) {
        g_node_cap = g_node_cap ? g_node_cap * 2 : 1024;
        g_nodes = realloc(g_nodes, (size_t)g_node_cap * sizeof(Node));
        if (!g_nodes) { perror("realloc nodes"); exit(1); }
    }
    int id = g_nnodes++;
    memset(&g_nodes[id], 0, sizeof(Node));
    g_nodes[id].parent = parent;
    g_nodes[id].depth = depth;
    g_nodes[id].name = strdup(name);
    if (!g_nodes[id].name) { perror("strdup node name"); exit(1); }
    pthread_mutex_unlock(&g_node_mtx);
    return id;
}

// Per-file record emitted by the parallel scan in --depth mode; node accounting
// (naive/files/priv/private-unique/sparse) is done single-threaded in the post-pass.
typedef struct { int node; uint64_t alloc, dlen, priv; int is_private; } FileRec;

// ---------------------------------------------------------------------------
// Groups: each immediate child (dir or file) of the scan root is one group.
// ---------------------------------------------------------------------------
// Upper bound on immediate-children groups. Cross-group sharing is computed by a
// per-cluster distinct-group scan (not a 64-bit mask), so this is just the size of
// the per-thread accumulator arrays — generous enough that no realistic scan root
// (a dir with thousands of direct children is already pathological) ever folds.
#define MAX_GROUPS 4096
static char    *g_group_names[MAX_GROUPS];
static int      g_ngroups = 0;
static pthread_mutex_t g_group_mtx = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_group_naive[MAX_GROUPS];
static uint64_t g_group_files[MAX_GROUPS];
static uint64_t g_group_private[MAX_GROUPS];

// Directory subtrees to prune during the walk (detected git worktrees, --exclude).
// Grown on demand: a fixed 256-slot array dropped every exclude past it without a
// word, and a scan given 1,032 walked 7 M files instead of 2.57 M. Sorted once
// before the walk (excludes_seal), so the per-directory check is a binary search
// instead of a strcmp against every exclude for every directory. The strings stay
// owned by the caller (argv, or the FFI caller's buffers) and must outlive the walk.
static const char **g_excludes = NULL;
static int g_nexcludes = 0;
static size_t g_excludes_cap = 0;

/** Appends one exclude path. 0 on success, -1 when the array cannot grow. */
static int excludes_add(const char *path) {
    if ((size_t)g_nexcludes == g_excludes_cap) {
        size_t next = g_excludes_cap ? g_excludes_cap * 2 : 64;
        const char **grown = realloc(g_excludes, next * sizeof(*g_excludes));
        if (!grown) return -1;
        g_excludes = grown;
        g_excludes_cap = next;
    }
    g_excludes[g_nexcludes++] = path;
    return 0;
}

static void excludes_clear(void) {
    free(g_excludes);
    g_excludes = NULL;
    g_nexcludes = 0;
    g_excludes_cap = 0;
}

static int cmp_cstr_ptr(const void *a, const void *b) {
    return strcmp(*(const char *const *)a, *(const char *const *)b);
}

/** Sorts the excludes for exclude_listed(). Call after the last excludes_add() and before the walk. */
static void excludes_seal(void) {
    if (g_nexcludes > 1) qsort(g_excludes, (size_t)g_nexcludes, sizeof(*g_excludes), cmp_cstr_ptr);
}

/** Exact string match against the sealed excludes, as the old linear strcmp scan matched. */
static int exclude_listed(const char *path) {
    return g_nexcludes > 0 &&
           bsearch(&path, g_excludes, (size_t)g_nexcludes, sizeof(*g_excludes), cmp_cstr_ptr) != NULL;
}

// Mount points of OTHER filesystems inside the scan root, pruned before the walk
// can touch them (`du -x` semantics). Two reasons:
//   1. Accounting: another volume's bytes are not this volume's used space, so
//      counting them makes the volume reconcile wrong by construction.
//   2. Robustness: /System/Volumes/Data on this machine contains an autofs trigger
//      (`map auto_home` at /System/Volumes/Data/home) and an NFS export (OrbStack
//      at ~/OrbStack). Descending into either can block a worker thread in an
//      uninterruptible syscall for as long as the server takes to answer.
// Pruning by PATH from getmntinfo() — before any open() — is what keeps that
// unreachable; deciding by the child's fsid would mean stat'ing the mount point,
// which is the very call that can block.
#define MAX_FOREIGN_MOUNTS 512
static char *g_foreign_mounts[MAX_FOREIGN_MOUNTS];
static int   g_nforeign = 0;

// ---------------------------------------------------------------------------
// Cloud-provider roots (macOS File Provider): ~/Library/CloudStorage/<provider>
// and ~/Library/Mobile Documents (iCloud Drive).
//
// These are NOT mount points — they sit on the same device as everything else,
// so the mount pruning above cannot see them — but reading them goes through the
// provider's extension. Measured here: all 16 workers parked in getattrlistbulk
// inside ~/Library/CloudStorage/Tresorit-*, zero progress, for minutes.
//
// Skipping them is also the CORRECT accounting. Their contents are largely
// dataless placeholders whose bytes live on someone else's disk, and touching a
// placeholder can trigger a download — a disk-usage tool must never quietly pull
// gigabytes over the network to measure them. `--include-cloud` opts back in.
// ---------------------------------------------------------------------------
#define MAX_CLOUD_ROOTS 128
static char *g_cloud_roots[MAX_CLOUD_ROOTS];
static int   g_ncloud = 0;
static int   g_skip_cloud = 1;
// `downloaded --include-cloud` walks the provider roots but keeps every dataless guard on: it lists files that are
// already on disk, so it must still never enter a dataless folder or let an open materialize one.
static int   g_walk_cloud_roots = 0;
static pthread_mutex_t g_cloud_mtx = PTHREAD_MUTEX_INITIALIZER;

/** True when `dirpath` is a `Library` whose child `name` is a cloud-provider root. */
static int is_cloud_root(const char *dirpath, const char *name) {
    if (!g_skip_cloud || g_walk_cloud_roots) return 0;
    if (strcmp(name, "CloudStorage") != 0 && strcmp(name, "Mobile Documents") != 0) return 0;
    size_t dl = strlen(dirpath);
    return dl >= 8 && strcmp(dirpath + dl - 8, "/Library") == 0;
}

static void note_cloud_root(const char *path) {
    pthread_mutex_lock(&g_cloud_mtx);
    if (g_ncloud < MAX_CLOUD_ROOTS) {
        char *c = strdup(path);
        if (c) g_cloud_roots[g_ncloud++] = c;
    }
    pthread_mutex_unlock(&g_cloud_mtx);
}

// ---------------------------------------------------------------------------
// Cloud-backed content that IS walked: File Provider domains outside the two
// skipped roots (Desktop and Documents synced to iCloud, a scan rooted inside a
// provider folder) and dataless files anywhere.
//
// Opening a dataless file asks fileproviderd to download it. So by default such
// content is measured from the listing alone, like `du` (allocated size, never an
// open() or an extent read), and every folder it came from is reported. Three
// guards, cheapest first:
//   1. SF_DATALESS from the listing (ATTR_CMN_FLAGS): a dataless file is never
//      opened and a dataless folder is never entered (entering one makes the
//      provider fetch its listing).
//   2. Files under a File Provider domain root are never opened. A domain root
//      carries the com.apple.file-provider-domain-id xattr. Roots live in a few
//      places only, so only those children are asked (see is_domain_candidate).
//   3. Each worker thread sets IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES to OFF,
//      so even a missed case fails in the kernel instead of downloading.
// --include-cloud lifts all three.
// Buckets: one per domain root, plus one per folder holding stray dataless files.
// ---------------------------------------------------------------------------
#define FP_DOMAIN_XATTR "com.apple.file-provider-domain-id"
#define MAX_CLOUD_BUCKETS 256
#define CLOUD_OTHER (MAX_CLOUD_BUCKETS + 1)   // overflow bucket id
typedef struct {
    char    *path;
    char     provider[96];   // the xattr value before its first '/', e.g. com.apple.CloudDocs.iCloudDriveFileProvider
    int      domain;         // 1 = a File Provider domain root, 0 = a folder with stray dataless files
    uint64_t files, dataless, dataless_dirs, local, cloud_only;
} CloudBucket;
static CloudBucket g_cb[MAX_CLOUD_BUCKETS + 2];   // ids 1..MAX, CLOUD_OTHER; slot 0 unused
static int g_ncb = 0;
static pthread_mutex_t g_cb_mtx = PTHREAD_MUTEX_INITIALIZER;
static int g_iopol_ok = 1;    // 0 when a worker could not set the materialize policy

/** 1 when `path` is a File Provider domain root; copies the provider id into prov. */
static int fp_domain_provider(const char *path, char *prov, size_t cap) {
    char val[512];
    ssize_t n = getxattr(path, FP_DOMAIN_XATTR, val, sizeof val - 1, 0, XATTR_NOFOLLOW);
    if (n < 0) return 0;
    val[n] = '\0';
    char *slash = strchr(val, '/');
    if (slash) *slash = '\0';
    snprintf(prov, cap, "%s", val);
    return 1;
}

/** Bucket id for `path` (interned). Never fails: past the cap it is CLOUD_OTHER. */
static int cloud_bucket(const char *path, int domain, const char *provider) {
    pthread_mutex_lock(&g_cb_mtx);
    int id = CLOUD_OTHER;
    for (int i = 1; i <= g_ncb; i++) {
        if (strcmp(g_cb[i].path, path) == 0) { id = i; goto out; }
    }
    if (g_ncb < MAX_CLOUD_BUCKETS) {
        id = ++g_ncb;
        memset(&g_cb[id], 0, sizeof g_cb[id]);
        g_cb[id].path = strdup(path);
        if (!g_cb[id].path) { perror("strdup cloud bucket"); exit(1); }
        g_cb[id].domain = domain;
        if (provider) snprintf(g_cb[id].provider, sizeof g_cb[id].provider, "%s", provider);
    }
out:
    pthread_mutex_unlock(&g_cb_mtx);
    return id;
}

static void cloud_add(int id, uint64_t files, uint64_t dataless, uint64_t dataless_dirs,
                      uint64_t local, uint64_t cloud_only) {
    pthread_mutex_lock(&g_cb_mtx);
    if (id == CLOUD_OTHER && !g_cb[CLOUD_OTHER].path) {
        g_cb[CLOUD_OTHER].path = strdup("(other folders)");
    }
    g_cb[id].files += files;
    g_cb[id].dataless += dataless;
    g_cb[id].dataless_dirs += dataless_dirs;
    g_cb[id].local += local;
    g_cb[id].cloud_only += cloud_only;
    pthread_mutex_unlock(&g_cb_mtx);
}

static void reset_cloud_buckets(void) {
    for (int i = 1; i <= MAX_CLOUD_BUCKETS + 1; i++) {
        free(g_cb[i].path);
        memset(&g_cb[i], 0, sizeof g_cb[i]);
    }
    g_ncb = 0;
    g_iopol_ok = 1;
}

/**
 * Where a File Provider domain root can sit: a child of a home folder
 * (/Users/<name>, also spelled under /System/Volumes/Data), a child of
 * <...>/Library/CloudStorage, and <...>/Library/Mobile Documents itself.
 * Only these children pay for a getxattr, so the hot walk stays unchanged.
 */
static int is_domain_candidate(const char *dirpath, const char *name) {
    size_t dl = strlen(dirpath);
    if (dl >= 21 && strcmp(dirpath + dl - 21, "/Library/CloudStorage") == 0) return 1;
    if (dl >= 8 && strcmp(dirpath + dl - 8, "/Library") == 0 && strcmp(name, "Mobile Documents") == 0) return 1;
    const char *rest = dirpath;
    if (strncmp(rest, "/System/Volumes/Data", 20) == 0) rest += 20;
    if (strncmp(rest, "/Users/", 7) != 0) return 0;
    rest += 7;
    return rest[0] != '\0' && strchr(rest, '/') == NULL;
}

/** Bucket id of the domain `sub` roots, or 0 when it is not a domain root. */
static int domain_bucket_for(const char *sub) {
    char prov[96];
    if (!fp_domain_provider(sub, prov, sizeof prov)) return 0;
    return cloud_bucket(sub, 1, prov);
}

/** The domain bucket a scan root sits in: the root itself or its nearest ancestor that is a domain root. */
static int root_domain_bucket(const char *target) {
    char buf[4096];
    snprintf(buf, sizeof buf, "%s", target);
    size_t n = strlen(buf);
    while (n > 1 && buf[n - 1] == '/') buf[--n] = '\0';
    for (;;) {
        int id = domain_bucket_for(buf);
        if (id) return id;
        char *slash = strrchr(buf, '/');
        if (!slash || slash == buf) return 0;
        *slash = '\0';
    }
}

/** Per-thread kernel guard: a dataless object fails to open instead of downloading. */
static void cloud_thread_guard(void) {
    if (!g_skip_cloud) return;
    if (setiopolicy_np(IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, IOPOL_SCOPE_THREAD,
                       IOPOL_MATERIALIZE_DATALESS_FILES_OFF) != 0) {
        __atomic_store_n(&g_iopol_ok, 0, __ATOMIC_RELAXED);
    }
}

/** Totals over all buckets. */
static void cloud_totals(uint64_t *files, uint64_t *dataless, uint64_t *dataless_dirs,
                         uint64_t *local, uint64_t *cloud_only) {
    *files = *dataless = *dataless_dirs = *local = *cloud_only = 0;
    for (int i = 1; i <= MAX_CLOUD_BUCKETS + 1; i++) {
        *files += g_cb[i].files;
        *dataless += g_cb[i].dataless;
        *dataless_dirs += g_cb[i].dataless_dirs;
        *local += g_cb[i].local;
        *cloud_only += g_cb[i].cloud_only;
    }
}

static char *json_escape(const char *s);

/** The "cloud_backed" JSON object body, appended through `emit`. Returns a malloc'd string. */
static char *cloud_json(void) {
    uint64_t files, dataless, ddirs, local, conly;
    cloud_totals(&files, &dataless, &ddirs, &local, &conly);
    size_t cap = 1024 + (size_t)(g_ncb + 1) * 512, len = 0;
    char *o = malloc(cap);
    if (!o) { perror("malloc cloud json"); exit(1); }
    len += (size_t)snprintf(o + len, cap - len,
        "{\"mode\": \"%s\", \"materialize_guard\": %s, \"files\": %llu, \"dataless_files\": %llu, "
        "\"dataless_dirs\": %llu, \"local_bytes\": %llu, \"cloud_only_bytes\": %llu, \"folders\": [",
        g_skip_cloud ? "stat-only" : "opened", (g_skip_cloud && g_iopol_ok) ? "true" : "false",
        (unsigned long long)files, (unsigned long long)dataless, (unsigned long long)ddirs,
        (unsigned long long)local, (unsigned long long)conly);
    int first = 1;
    for (int i = 1; i <= MAX_CLOUD_BUCKETS + 1; i++) {
        CloudBucket *b = &g_cb[i];
        if (!b->path || (b->files == 0 && b->dataless_dirs == 0)) continue;
        char *pesc = json_escape(b->path);
        char *vesc = json_escape(b->provider);
        size_t need = strlen(pesc) + strlen(vesc) + 320;
        if (len + need >= cap) { cap = (cap + need) * 2; o = realloc(o, cap); if (!o) { perror("realloc cloud json"); exit(1); } }
        len += (size_t)snprintf(o + len, cap - len,
            "%s{\"path\": \"%s\", \"domain\": %s, \"provider\": \"%s\", \"files\": %llu, \"dataless_files\": %llu, "
            "\"dataless_dirs\": %llu, \"local_bytes\": %llu, \"cloud_only_bytes\": %llu}",
            first ? "" : ", ", pesc, b->domain ? "true" : "false", vesc,
            (unsigned long long)b->files, (unsigned long long)b->dataless, (unsigned long long)b->dataless_dirs,
            (unsigned long long)b->local, (unsigned long long)b->cloud_only);
        first = 0;
        free(pesc);
        free(vesc);
    }
    if (len + 4 >= cap) { cap += 8; o = realloc(o, cap); if (!o) { perror("realloc cloud json"); exit(1); } }
    len += (size_t)snprintf(o + len, cap - len, "]}");
    return o;
}

static int is_excluded(const char *path) {
    if (exclude_listed(path)) return 1;
    for (int i = 0; i < g_nforeign; i++)
        if (strcmp(g_foreign_mounts[i], path) == 0) return 1;
    return 0;
}

// ---------------------------------------------------------------------------
// Permission denials. A tree the scanner cannot open is a silent hole in the
// total (on this machine .DocumentRevisions-V100 / .Spotlight-V100 / .fseventsd
// hid ~132 GB), so every EACCES/EPERM is counted and the first MAX_DENIED paths
// are kept for the report.
// ---------------------------------------------------------------------------
#define MAX_DENIED 64
static char    *g_denied_paths[MAX_DENIED];
static int      g_denied_kept = 0;
static uint64_t g_denied_dirs = 0, g_denied_files = 0;
static pthread_mutex_t g_denied_mtx = PTHREAD_MUTEX_INITIALIZER;

// A directory listing that fails PART WAY (getattrlistbulk returning -1) is a
// silent truncation, not an end of directory: without this counter a subtree on
// a filesystem answering ENOTSUP or a transient EIO reads exactly like a clean
// empty scan, and the caller never falls back to its own walk.
static uint64_t g_read_errors = 0;

static void note_read_error(const char *op, const char *path, int err) {
    pthread_mutex_lock(&g_denied_mtx);
    g_read_errors++;
    pthread_mutex_unlock(&g_denied_mtx);
    fprintf(stderr, "%s failed in %s: %s\n", op, path, strerror(err));
}

/** A folder with r but no x opens and then refuses its listing: a denial the report names, like one that does not open. */
static int is_denial(int err) { return err == EACCES || err == EPERM; }

static void note_denied(const char *path, int is_dir) {
    pthread_mutex_lock(&g_denied_mtx);
    if (is_dir) g_denied_dirs++; else g_denied_files++;
    if (g_denied_kept < MAX_DENIED) {
        char *c = strdup(path);
        if (c) g_denied_paths[g_denied_kept++] = c;
    }
    pthread_mutex_unlock(&g_denied_mtx);
}

static int intern_group(const char *name) {
    pthread_mutex_lock(&g_group_mtx);
    int r = MAX_GROUPS - 1;
    for (int i = 0; i < g_ngroups; i++) {
        if (strcmp(g_group_names[i], name) == 0) { r = i; goto out; }
    }
    if (g_ngroups < MAX_GROUPS) {
        g_group_names[g_ngroups] = strdup(name);
        if (!g_group_names[g_ngroups]) { perror("strdup group name"); exit(1); }
        r = g_ngroups++;
    }
out:
    pthread_mutex_unlock(&g_group_mtx);
    return r;
}

// ---------------------------------------------------------------------------
// Extent record (per thread, then merged globally). `node` is the file's leaf
// tree-node (its directory clamped to --depth), used only in --depth tree mode.
// ---------------------------------------------------------------------------
typedef struct { uint64_t dev; uint64_t len; int group; int node; uint32_t file; } Ext;

// ---------------------------------------------------------------------------
// Partner mode (`tools du clones`): phase 1 scans the TARGET and merges its
// extents into g_tgt_ranges; phase 2 re-walks the wider ROOT and, for every
// shared file outside the target, reports how many of its bytes land inside
// those ranges — i.e. which concrete paths the target's blocks also live at.
// ---------------------------------------------------------------------------
typedef struct { char *path; uint64_t bytes; } PartnerRec;
typedef struct { uint64_t start, end; } Range;
static Range   *g_tgt_ranges = NULL;
static size_t   g_ntgt_ranges = 0;
static int      g_partner_mode = 0;
static const char *g_partner_target = NULL;   // absolute path, no trailing slash
static size_t   g_partner_target_len = 0;

typedef struct {
    Ext     *exts;
    size_t   n, cap;
    uint64_t naive;                     // sum alloc for this thread's files
    uint64_t unique_private;            // sum dlen of fully-private (skipped) files — MAPPED
    uint64_t unique_private_alloc;      // sum alloc of the same files — ALLOCATED blocks
    uint64_t priv_sum;                  // sum of privatesize across all files
    uint64_t apparent;                  // sum dlen of accounted files (sparse count full)
    uint64_t sparse_extra;              // sum (dlen - alloc) over files where dlen > alloc
    uint64_t sparse_files;              // count of those files
    uint64_t compressed_files, compressed_logical, compressed_alloc;
    uint64_t group_naive[MAX_GROUPS];
    uint64_t group_files[MAX_GROUPS];
    uint64_t group_private[MAX_GROUPS];
    uint64_t files_listed;              // all regular files seen
    uint64_t files_accounted;           // alloc>0 && >=min  (private + shared)
    uint64_t files_opened;              // shared files actually opened+scanned
    uint64_t files_cached;              // shared files served from the extent cache
    uint64_t priv_opened;               // sum privatesize over files whose extents we collected
    int      tid;                       // thread index, for minting globally unique file ids
    uint32_t file_seq;
    FileRec *recs;                      // --depth mode: per-file node records
    size_t   nrecs, rec_cap;
    PartnerRec *partners;               // partner mode: files overlapping the target
    size_t   npartners, partner_cap;
    CacheRec *crecs;                    // cache write-back records
    size_t   ncrecs, crec_cap;
} ThreadOut;

/** Worker count of the walk in flight; the stride next_file_id mints ids on. */
static int g_walk_threads = 1;

/**
 * A globally unique id for one scanned file, minted per worker so no atomics are
 * needed: worker t hands out t, t+N, t+2N, … for N workers, so no two workers can
 * produce the same id at any thread count. (A bit-field split cannot say that: it
 * fixes a ceiling on the thread index, and --threads accepts up to 1024.) Only
 * files whose extents we actually collect get one, which is what the
 * outside-sharing detection below needs, see merge_pass's single-file clusters.
 *
 * Ids wrap after 2^32, which is unreachable: every id owns at least one 32-byte
 * Ext, so 4.3e9 files is >137 GB of extent array and the scan dies on malloc long
 * before an id repeats.
 */
static uint32_t next_file_id(ThreadOut *t) {
    return t->file_seq++ * (uint32_t)g_walk_threads + (uint32_t)t->tid;
}

static void ext_push(ThreadOut *t, uint64_t dev, uint64_t len, int group, int node, uint32_t file) {
    if (t->n == t->cap) {
        t->cap = t->cap ? t->cap * 2 : 8192;
        t->exts = realloc(t->exts, t->cap * sizeof(Ext));
        if (!t->exts) { perror("realloc exts"); exit(1); }
    }
    t->exts[t->n].dev = dev;
    t->exts[t->n].len = len;
    t->exts[t->n].group = group;
    t->exts[t->n].node = node;
    t->exts[t->n].file = file;
    t->n++;
}

static void rec_push(ThreadOut *t, int node, uint64_t alloc, uint64_t dlen, uint64_t priv, int is_private) {
    if (t->nrecs == t->rec_cap) {
        t->rec_cap = t->rec_cap ? t->rec_cap * 2 : 8192;
        t->recs = realloc(t->recs, t->rec_cap * sizeof(FileRec));
        if (!t->recs) { perror("realloc recs"); exit(1); }
    }
    t->recs[t->nrecs].node = node;
    t->recs[t->nrecs].alloc = alloc;
    t->recs[t->nrecs].dlen = dlen;
    t->recs[t->nrecs].priv = priv;
    t->recs[t->nrecs].is_private = is_private;
    t->nrecs++;
}

static void crec_push(ThreadOut *t, uint64_t fileid, uint64_t mtime_ns, uint64_t dlen, uint64_t alloc,
                      size_t ext_start, uint32_t ext_count) {
    if (t->ncrecs == t->crec_cap) {
        t->crec_cap = t->crec_cap ? t->crec_cap * 2 : 8192;
        t->crecs = realloc(t->crecs, t->crec_cap * sizeof(CacheRec));
        if (!t->crecs) { perror("realloc crecs"); exit(1); }
    }
    t->crecs[t->ncrecs].fileid = fileid;
    t->crecs[t->ncrecs].mtime_ns = mtime_ns;
    t->crecs[t->ncrecs].dlen = dlen;
    t->crecs[t->ncrecs].alloc = alloc;
    t->crecs[t->ncrecs].ext_start = ext_start;
    t->crecs[t->ncrecs].ext_count = ext_count;
    t->ncrecs++;
}

/** Binary search the mmap'd cache. Returns NULL on miss or when the identity moved. */
static const CacheEnt *cache_lookup(uint64_t fileid, uint64_t mtime_ns, uint64_t dlen, uint64_t alloc) {
    if (!g_cache_ents || g_cache_nents == 0) return NULL;
    uint64_t lo = 0, hi = g_cache_nents;
    while (lo < hi) {
        uint64_t mid = lo + (hi - lo) / 2;
        if (g_cache_ents[mid].fileid < fileid) lo = mid + 1; else hi = mid;
    }
    if (lo >= g_cache_nents || g_cache_ents[lo].fileid != fileid) return NULL;
    const CacheEnt *e = &g_cache_ents[lo];
    if (e->mtime_ns != mtime_ns || e->dlen != dlen || e->alloc != alloc) return NULL;
    if (!range_within(e->ext_off, e->ext_count, g_cache_nexts)) return NULL;   // corrupt/truncated
    return e;
}

static void partner_push(ThreadOut *t, const char *path, uint64_t bytes) {
    if (t->npartners == t->partner_cap) {
        t->partner_cap = t->partner_cap ? t->partner_cap * 2 : 256;
        t->partners = realloc(t->partners, t->partner_cap * sizeof(PartnerRec));
        if (!t->partners) { perror("realloc partners"); exit(1); }
    }
    t->partners[t->npartners].path = strdup(path);
    if (!t->partners[t->npartners].path) { perror("strdup partner path"); exit(1); }
    t->partners[t->npartners].bytes = bytes;
    t->npartners++;
}

// Bytes of [s,e) that fall inside the merged target ranges (binary search to the
// first range that can overlap, then walk forward while ranges still start before e).
static uint64_t range_overlap(uint64_t s, uint64_t e) {
    if (g_ntgt_ranges == 0 || e <= s) return 0;
    size_t lo = 0, hi = g_ntgt_ranges;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (g_tgt_ranges[mid].end <= s) lo = mid + 1; else hi = mid;
    }
    uint64_t sum = 0;
    for (size_t i = lo; i < g_ntgt_ranges && g_tgt_ranges[i].start < e; i++) {
        uint64_t a = g_tgt_ranges[i].start > s ? g_tgt_ranges[i].start : s;
        uint64_t b = g_tgt_ranges[i].end   < e ? g_tgt_ranges[i].end   : e;
        if (b > a) sum += b - a;
    }
    return sum;
}

/** True when `path` is the partner target itself or lives inside it. */
static int under_partner_target(const char *path) {
    if (!g_partner_target) return 0;
    if (strncmp(path, g_partner_target, g_partner_target_len) != 0) return 0;
    char after = path[g_partner_target_len];
    return after == '\0' || after == '/';
}

// ---------------------------------------------------------------------------
// Extent scan of ONE already-open shared file.
// ---------------------------------------------------------------------------
static void scan_shared_file(ThreadOut *t, int fd, off_t size, int group, int node, uint32_t file) {
    off_t off = 0;
    while (off < size) {
        struct log2phys l2p;
        memset(&l2p, 0, sizeof(l2p));
        l2p.l2p_contigbytes = size - off;   // IN: bytes to query
        l2p.l2p_devoffset   = off;          // IN: file offset
        if (fcntl(fd, F_LOG2PHYS_EXT, &l2p) < 0) break;
        off_t contig = l2p.l2p_contigbytes; // OUT: contiguous bytes at this offset
        if (contig <= 0) break;
        if ((uint64_t)l2p.l2p_devoffset != (uint64_t)-1) // (off_t)-1 => sparse hole, skip
            ext_push(t, (uint64_t)l2p.l2p_devoffset, (uint64_t)contig, group, node, file);
        off += contig;
    }
}

/**
 * decmpfs keeps a compressed file's payload in its resource fork, so a compressed file is mapped through that fork
 * (opening the data fork asks APFS for logical bytes) and a plain one through its data fork. Both phases of the
 * partner query and the scan use this one choice, so their ranges describe the same blocks. Sets *span to the
 * bytes to map: 0 when nothing is mapped (an inline compressed file has no fork). Returns the fd, or -1 with errno.
 */
static int open_mapped_payload(int dfd, const char *name, uint32_t fflags, off_t dlen, off_t *span) {
    *span = dlen;
    if (!(fflags & UF_COMPRESSED)) return openat(dfd, name, O_RDONLY | O_NONBLOCK);

    size_t plen = strlen(name) + sizeof "/..namedfork/rsrc";
    char *forkname = malloc(plen);
    if (!forkname) { perror("malloc resource fork"); exit(1); }
    snprintf(forkname, plen, "%s/..namedfork/rsrc", name);
    int fd = openat(dfd, forkname, O_RDONLY | O_NONBLOCK);
    free(forkname);
    *span = 0;
    struct stat st;
    if (fd >= 0 && fstat(fd, &st) == 0 && st.st_size > 0) {
        // APFS can reserve blocks beyond the resource fork's EOF.
        // Query those too or an otherwise shared fork loses its tail allocation.
        *span = st.st_blocks * 512 > st.st_size ? st.st_blocks * 512 : st.st_size;
    }
    return fd;
}

/** Partner mode: same walk, but sum the file's overlap with the target ranges. */
static uint64_t overlap_shared_file(int fd, off_t size) {
    off_t off = 0;
    uint64_t sum = 0;
    while (off < size) {
        struct log2phys l2p;
        memset(&l2p, 0, sizeof(l2p));
        l2p.l2p_contigbytes = size - off;
        l2p.l2p_devoffset   = off;
        if (fcntl(fd, F_LOG2PHYS_EXT, &l2p) < 0) break;
        off_t contig = l2p.l2p_contigbytes;
        if (contig <= 0) break;
        if ((uint64_t)l2p.l2p_devoffset != (uint64_t)-1)
            sum += range_overlap((uint64_t)l2p.l2p_devoffset, (uint64_t)l2p.l2p_devoffset + (uint64_t)contig);
        off += contig;
    }
    return sum;
}

// ---------------------------------------------------------------------------
// Directory work queue. Parallelizes both the getattrlistbulk walk AND the
// inline extent scan of shared files. `node`/`depth` carry the --depth tree
// position (node = the file's directory clamped to g_maxdepth).
// ---------------------------------------------------------------------------
typedef struct { char *path; int group; int node; int depth; int cloud; } DirJob;
static DirJob *g_q = NULL;
static size_t  g_qn = 0, g_qcap = 0, g_pending = 0;
static int     g_done = 0;
static pthread_mutex_t g_qmtx = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_qcv  = PTHREAD_COND_INITIALIZER;

// ---------------------------------------------------------------------------
// Pace: how much of the Mac a walk takes (--performance).
//
// APFS answers private sizes and extent maps under one lock, so more threads only
// wait for each other in the kernel. Measured 2026-12-29 on one checkout, 16 cores
// (benchmarks-du.md): a clonesize scan took 4.8 s and 35.3 CPU s with 16 threads,
// 3.4 s and 5.7 CPU s with 2. A listing walk (no private size) scales to about 4,
// and 8 is a little faster for more CPU. So no level starts a thread per core.
//
// auto starts from the load average, then a pacer thread reads the CPU ticks once a
// second and moves g_active: workers with a higher id park until there is room.
// At the low level a worker also runs at utility QoS, so other work goes first.
// ---------------------------------------------------------------------------
enum { PERF_AUTO = 0, PERF_LOW, PERF_BALANCED, PERF_FAST };
static int g_perf = PERF_AUTO;                 // what the caller asked for
static int g_level = PERF_BALANCED;            // the level in force, atomic
static int g_active = 1 << 30;                 // workers with a lower id take jobs, under g_qmtx
static int g_active_peak = 0;                  // the most workers allowed at once in this run
static int g_paced = 0;                        // this walk has a pacer
static int g_listing_walk = 0;                 // no private size and no extent map: scales further
static pthread_cond_t g_parkcv = PTHREAD_COND_INITIALIZER;   // workers above g_active
static pthread_cond_t g_pacecv = PTHREAD_COND_INITIALIZER;   // the pacer's nap

#define PACE_BUSY_LOW   70.0    // the rest of the Mac uses this many percent or more: low
#define PACE_BUSY_FAST  40.0    // less than this: fast

static int parse_performance(const char *s) {
    if (!strcmp(s, "auto")) return PERF_AUTO;
    if (!strcmp(s, "low")) return PERF_LOW;
    if (!strcmp(s, "balanced")) return PERF_BALANCED;
    if (!strcmp(s, "fast")) return PERF_FAST;
    return -1;
}

static int cpu_count(void) {
    long nc = sysconf(_SC_NPROCESSORS_ONLN);
    return nc > 0 ? (int)nc : 4;
}

static int level_threads(int level, int listing) {
    int n = level == PERF_LOW ? 1 : level == PERF_FAST ? 4 : 2;
    if (listing) n *= 2;
    int nc = cpu_count();
    return n < nc ? n : nc;
}

/** The level for a machine where everything but this process keeps `busy` percent of the cores occupied. */
static int level_for_busy(double busy) {
    return busy >= PACE_BUSY_LOW ? PERF_LOW : busy < PACE_BUSY_FAST ? PERF_FAST : PERF_BALANCED;
}

/** The first guess, before a tick sample exists. The load average counts waiting threads too, so it only leans low. */
static int level_from_load(void) {
    double l[1];
    if (getloadavg(l, 1) != 1) return PERF_BALANCED;
    return level_for_busy(100.0 * l[0] / cpu_count());
}

/** The level this run starts at. A caller that fixed the thread count and named no level keeps its own priority. */
static int start_level(void) {
    if (g_perf != PERF_AUTO) return g_perf;
    return g_nthreads > 0 ? PERF_BALANCED : level_from_load();
}

/** Busy and total ticks of all cores since boot. Each counter is 32-bit and wraps. */
static int read_ticks(uint32_t t[CPU_STATE_MAX]) {
    static mach_port_t host = MACH_PORT_NULL;
    if (host == MACH_PORT_NULL) host = mach_host_self();
    host_cpu_load_info_data_t info;
    mach_msg_type_number_t n = HOST_CPU_LOAD_INFO_COUNT;
    if (host_statistics(host, HOST_CPU_LOAD_INFO, (host_info_t)&info, &n) != KERN_SUCCESS) return -1;
    for (int i = 0; i < CPU_STATE_MAX; i++) t[i] = info.cpu_ticks[i];
    return 0;
}

static double own_cpu_s(void) {
    struct rusage ru;
    getrusage(RUSAGE_SELF, &ru);
    return ru.ru_utime.tv_sec + ru.ru_stime.tv_sec + (ru.ru_utime.tv_usec + ru.ru_stime.tv_usec) / 1e6;
}

static void set_level(int level) {
    __atomic_store_n(&g_level, level, __ATOMIC_RELAXED);
}

static double now_s(void);

static void *pacer(void *arg) {
    (void)arg;
    uint32_t before[CPU_STATE_MAX], after[CPU_STATE_MAX];
    int have = read_ticks(before) == 0;
    double own = own_cpu_s(), at = now_s();
    // Tests only: a new level every so many ms whatever the load, so workers park and wake all the time.
    const char *cycle_ms = getenv("CLONESIZE_TEST_PACE_MS");
    int cycle = 0;
    pthread_mutex_lock(&g_qmtx);
    while (!g_done) {
        struct timespec nap = { 1, 0 };
        if (cycle_ms) { nap.tv_sec = 0; nap.tv_nsec = atol(cycle_ms) * 1000000L; }
        pthread_cond_timedwait_relative_np(&g_pacecv, &g_qmtx, &nap);
        if (g_done) break;
        pthread_mutex_unlock(&g_qmtx);
        double busy = 0;
        int sampled = 0;
        if (read_ticks(after) == 0) {
            if (!have) {
                // The first reading never came: this one is the start, and there is nothing to subtract from yet.
                memcpy(before, after, sizeof before);
                have = 1;
                own = own_cpu_s(); at = now_s();
            } else {
                double total = 0;
                for (int i = 0; i < CPU_STATE_MAX; i++) total += (uint32_t)(after[i] - before[i]);
                double idle = (uint32_t)(after[CPU_STATE_IDLE] - before[CPU_STATE_IDLE]);
                // The counters stand still for up to a second: then keep the old reading and wait on.
                if (total > 0) {
                    double t = now_s(), mine = own_cpu_s();
                    busy = 100.0 * (1.0 - idle / total) - 100.0 * (mine - own) / ((t - at) * cpu_count());
                    own = mine; at = t;
                    sampled = 1;
                    memcpy(before, after, sizeof before);
                }
            }
        }
        pthread_mutex_lock(&g_qmtx);
        if (cycle_ms) { sampled = 1; cycle = (cycle + 1) % 3; }
        if (sampled) {
            int level = cycle_ms ? PERF_LOW + cycle : level_for_busy(busy);
            int active = level_threads(level, g_listing_walk);
            set_level(level);
            if (active > g_active) pthread_cond_broadcast(&g_parkcv);
            g_active = active;
            if (active > g_active_peak) g_active_peak = active;
        }
    }
    pthread_mutex_unlock(&g_qmtx);
    return NULL;
}

/** Sets this run's level and answers how many workers to start; with auto the pacer decides how many of them work. */
static int resolve_threads(int listing) {
    int level = start_level();
    set_level(level);
    g_listing_walk = listing;
    g_paced = g_perf == PERF_AUTO && g_nthreads <= 0;
    g_active = 1 << 30;
    int n = g_nthreads > 0 ? g_nthreads : level_threads(level, listing);
    g_active_peak = n;
    if (!g_paced) return n;
    g_active = n;
    return level_threads(PERF_FAST, listing);
}

/** Runs the calling worker at the level's QoS: utility at low, its own class otherwise. */
static void follow_level(int *applied, qos_class_t own) {
    int low = __atomic_load_n(&g_level, __ATOMIC_RELAXED) == PERF_LOW;
    if (low == *applied) return;
    *applied = low;
    pthread_set_qos_class_self_np(low ? QOS_CLASS_UTILITY : own == QOS_CLASS_UNSPECIFIED ? QOS_CLASS_DEFAULT : own, 0);
}

/** Waits for the next directory. 0 when the walk is over. */
static int take_job(int tid, DirJob *job) {
    pthread_mutex_lock(&g_qmtx);
    for (;;) {
        if (g_qn == 0 && g_done) { pthread_mutex_unlock(&g_qmtx); return 0; }
        if (tid >= g_active) {
            // This thread may have eaten the signal for a job it must not take: pass it on, then park.
            if (g_qn > 0) pthread_cond_signal(&g_qcv);
            pthread_cond_wait(&g_parkcv, &g_qmtx);
            continue;
        }
        if (g_qn > 0) break;
        pthread_cond_wait(&g_qcv, &g_qmtx);
    }
    *job = g_q[--g_qn];
    pthread_mutex_unlock(&g_qmtx);
    return 1;
}

static void finish_job(void) {
    pthread_mutex_lock(&g_qmtx);
    if (--g_pending == 0) {
        g_done = 1;
        pthread_cond_broadcast(&g_qcv);
        pthread_cond_broadcast(&g_parkcv);
        pthread_cond_broadcast(&g_pacecv);
    }
    pthread_mutex_unlock(&g_qmtx);
}

/** Starts `n` workers (and the pacer when this walk has one) and waits for all of them. */
static void run_workers(int n, void *(*fn)(void *), char *outs, size_t out_size) {
    pthread_t *th = calloc(n, sizeof(pthread_t)), pace;
    if (!th) { perror("calloc workers"); exit(1); }
    int paced = g_paced && pthread_create(&pace, NULL, pacer, NULL) == 0;
    for (int i = 0; i < n; i++) {
        if (pthread_create(&th[i], NULL, fn, outs + (size_t)i * out_size) != 0) { perror("pthread_create"); exit(1); }
    }
    for (int i = 0; i < n; i++) pthread_join(th[i], NULL);
    if (paced) pthread_join(pace, NULL);
    free(th);
}

/** `cloud`: the domain bucket id the folder sits in, 0 when it is not inside a File Provider domain. */
static void q_push(char *path, int group, int node, int depth, int cloud) {
    pthread_mutex_lock(&g_qmtx);
    if (g_qn == g_qcap) {
        g_qcap = g_qcap ? g_qcap * 2 : 4096;
        g_q = realloc(g_q, g_qcap * sizeof(DirJob));
        if (!g_q) { perror("realloc dirq"); exit(1); }
    }
    g_q[g_qn].path = path;
    g_q[g_qn].group = group;
    g_q[g_qn].node = node;
    g_q[g_qn].depth = depth;
    g_q[g_qn].cloud = cloud;
    g_qn++;
    g_pending++;
    pthread_cond_signal(&g_qcv);
    pthread_mutex_unlock(&g_qmtx);
}

// getattrlistbulk entry layout (4-byte packed, FSOPT_PACK_INVAL_ATTRS). Fields
// appear in sys/attr.h BIT order, not request order, so inserting an attribute
// shifts everything after it — verified empirically against fstatat() each time
// one was added here:
//   0  u32 length | 4 returned_attrs(20) | 24 name attrref(8) | 32 objtype(4)
//   36 modtime timespec(16) | 52 flags u32(4) | 56 fileid u64(8) | 64 linkcount u32(4)
//   68 alloc off_t(8) | 76 datalength off_t(8) | 84 privatesize off_t(8)
// `flags` is st_flags (ATTR_CMN_FLAGS, 0x00040000, between MODTIME and FILEID).
static struct attrlist g_al;
static uint64_t g_alopt;

static void process_dir(ThreadOut *t, const char *dirpath, int dirgroup, int dirnode, int depth, int dircloud) {
    int dfd = open(dirpath, O_RDONLY | O_DIRECTORY | O_NONBLOCK);
    if (dfd < 0) {
        if (errno == EACCES || errno == EPERM) note_denied(dirpath, 1);
        return;
    }
    // Cloud-backed files in this folder, flushed into one bucket at the end: the
    // domain's when the folder is inside one, else this folder's own (stray dataless files).
    uint64_t c_files = 0, c_dataless = 0, c_ddirs = 0, c_local = 0, c_only = 0;
    char buf[64 * 1024];
    for (;;) {
        int n = getattrlistbulk(dfd, &g_al, buf, sizeof buf, g_alopt);
        if (n <= 0) break;
        char *p = buf;
        for (int e = 0; e < n; e++) {
            char *entry = p;
            uint32_t len; memcpy(&len, entry, 4);
            uint32_t off = 4 + 20;
            int32_t nameoff; memcpy(&nameoff, entry + off, 4);
            const char *name = entry + off + nameoff;
            off += 8;
            uint32_t objtype; memcpy(&objtype, entry + off, 4); off += 4;
            int64_t  mtime, mnsec;
            memcpy(&mtime, entry + off, 8);
            memcpy(&mnsec, entry + off + 8, 8);
            off += 16;                                                    // timespec: sec + nsec
            uint32_t fflags;  memcpy(&fflags,  entry + off, 4); off += 4;
            uint64_t fileid;  memcpy(&fileid,  entry + off, 8); off += 8;
            uint32_t nlink;   memcpy(&nlink,   entry + off, 4); off += 4;
            off_t alloc; memcpy(&alloc, entry + off, 8); off += 8;
            off_t dlen;  memcpy(&dlen,  entry + off, 8); off += 8;
            off_t priv;  memcpy(&priv,  entry + off, 8); off += 8;
            p += len;

            if (objtype == VDIR) {
                if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
                int g = (dirgroup < 0) ? intern_group(name) : dirgroup;
                size_t pl = strlen(dirpath), nl = strlen(name);
                char *sub = malloc(pl + 1 + nl + 1);
                memcpy(sub, dirpath, pl); sub[pl] = '/'; memcpy(sub + pl + 1, name, nl + 1);
                if ((g_nexcludes || g_nforeign) && is_excluded(sub)) { free(sub); continue; }
                if (is_cloud_root(dirpath, name)) { note_cloud_root(sub); free(sub); continue; }
                int childcloud = dircloud;
                if (!childcloud && is_domain_candidate(dirpath, name)) childcloud = domain_bucket_for(sub);
                // Entering a dataless folder makes the provider fetch its listing.
                if (g_skip_cloud && (fflags & SF_DATALESS)) {
                    if (childcloud && childcloud != dircloud) cloud_add(childcloud, 0, 0, 1, 0, 0);
                    else c_ddirs++;
                    free(sub);
                    continue;
                }
                // --depth: a child at depth<=maxdepth is its own node; deeper dirs
                // inherit their depth-maxdepth ancestor's node.
                int childnode = dirnode;
                if (g_maxdepth >= 0 && depth + 1 <= g_maxdepth) childnode = intern_node(dirnode, name, depth + 1);
                q_push(sub, g, childnode, depth + 1, childcloud);
                continue;
            }
            if (objtype != VREG) continue; // symlinks/others: skip (du doesn't follow either)

            int g = (dirgroup < 0) ? intern_group(name) : dirgroup;
            t->files_listed++;
            // --changed-within: attribute only files touched inside the window.
            // Directories are still descended — a fresh file can sit in an old dir.
            if (g_mtime_min && (uint64_t)mtime < g_mtime_min) continue;
            int dataless = (fflags & SF_DATALESS) != 0;
            int cloud = dircloud || dataless;
            if (cloud) {
                c_files++;
                c_local += (uint64_t)alloc;
                if (dataless) { c_dataless++; c_only += (uint64_t)dlen; }
            }
            t->priv_sum += (uint64_t)priv;
            if ((fflags & UF_COMPRESSED) && alloc == 0 && g_min_blocks == 0) {
                t->compressed_files++;
                t->compressed_logical += (uint64_t)dlen;
            }
            if (alloc == 0 || (size_t)alloc < g_min_blocks) continue;

            uint64_t a = (uint64_t)alloc;
            t->naive += a;
            t->group_naive[g] += a;
            t->group_files[g] += 1;
            t->group_private[g] += (uint64_t)priv;
            t->files_accounted++;
            t->apparent += (uint64_t)dlen;
            if (fflags & UF_COMPRESSED) {
                t->compressed_files++;
                t->compressed_logical += (uint64_t)dlen;
                t->compressed_alloc += a;
            }
            if (!(fflags & UF_COMPRESSED) && (uint64_t)dlen > a) {
                t->sparse_extra += (uint64_t)dlen - a;
                t->sparse_files++;
            }

            // Cloud-backed, stat-only: counted from the listing like `du` (its whole
            // allocation as unique), never opened, so no extent read can download it.
            if (cloud && g_skip_cloud) {
                if (g_partner_mode) continue;
                t->unique_private += (uint64_t)dlen;
                t->unique_private_alloc += a;
                if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 1);
                continue;
            }

            // decmpfs keeps its payload outside the data fork. Map the resource
            // fork directly; opening the data fork asks APFS for logical bytes.
            if ((fflags & UF_COMPRESSED) && !g_partner_mode) {
                off_t span;
                int rfd = open_mapped_payload(dfd, name, fflags, dlen, &span);
                size_t start = t->n;
                if (rfd >= 0) {
                    t->files_opened++;
                    if (span > 0) scan_shared_file(t, rfd, span, g, g_maxdepth >= 0 ? dirnode : -1, next_file_id(t));
                    close(rfd);
                }
                if (t->n == start) {
                    // Inline decmpfs has no resource fork and no mapped payload.
                    // Count its reported allocation conservatively, never zero it.
                    t->unique_private += a;
                    t->unique_private_alloc += a;
                    if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 3);
                } else {
                    t->priv_opened += (uint64_t)priv;
                    if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 2);
                }
                continue;
            }

            // Partner mode: only shared files can host another file's blocks, so
            // the private-file skip below doubles as the partner-mode filter.
            if (g_partner_mode) {
                if ((uint64_t)priv >= a && nlink <= 1 && a >= (uint64_t)dlen) continue;
                size_t pl = strlen(dirpath), nl = strlen(name);
                char *full = malloc(pl + 1 + nl + 1);
                if (!full) { perror("malloc partner path"); exit(1); }
                memcpy(full, dirpath, pl); full[pl] = '/'; memcpy(full + pl + 1, name, nl + 1);
                if (under_partner_target(full)) { free(full); continue; }
                // The target's ranges (phase 1) hold a compressed file's resource-fork extents, so a compressed
                // holder is mapped through its fork here too; its data fork would never meet them.
                off_t span;
                int pfd = open_mapped_payload(dfd, name, fflags, dlen, &span);
                if (pfd < 0) {
                    if (errno == EACCES || errno == EPERM) note_denied(full, 0);
                    free(full);
                    continue;
                }
                t->files_opened++;
                uint64_t ov = span > 0 ? overlap_shared_file(pfd, span) : 0;
                close(pfd);
                if (ov > 0) partner_push(t, full, ov);
                free(full);
                continue;
            }

            // NOSKIP=1 (env) disables the skip optimization below — every file is
            // opened + extent-scanned, matching the pre-skip engine. Intentional
            // cross-check escape hatch: the skip must produce byte-identical output
            // to NOSKIP, so it's the harness for proving the optimization exact.
            static int noskip = -1;
            if (noskip < 0) noskip = getenv("NOSKIP") ? 1 : 0;
            // Skip the open ONLY when the file shares nothing (priv==alloc), is not
            // hardlinked, and is not sparse. Then its unique contribution equals the
            // scan's result WITHOUT opening it: the mapped-extent bytes == datalength
            // (the extent scan sums logical/mapped bytes, block-slack excluded — so we
            // add dlen, NOT alloc). Guards:
            //  - nlink>1: a hardlinked inode reports priv==alloc on every dentry
            //    (privatesize is per-inode) but all dentries map to the same extents,
            //    which the merge must dedup — so scan them.
            //  - alloc<dlen: sparse file (holes); its mapped bytes < dlen, so scan it.
            if (!noskip && (uint64_t)priv >= a && nlink <= 1 && a >= (uint64_t)dlen) {
                t->unique_private += (uint64_t)dlen;
                t->unique_private_alloc += a;
                if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 1);
                continue;
            }
            // Shares some blocks. Its extent map is the expensive part (~17µs of
            // open+fcntl+close), so try the cache before paying for it.
            uint64_t mtime_ns = (uint64_t)mtime * 1000000000ULL + (uint64_t)mnsec;
            size_t ext_start = t->n;
            if (g_cache_read) {
                const CacheEnt *hit = cache_lookup(fileid, mtime_ns, (uint64_t)dlen, a);
                if (hit) {
                    uint32_t fid = next_file_id(t);
                    for (uint32_t x = 0; x < hit->ext_count; x++) {
                        const CacheExt *ce = &g_cache_exts[hit->ext_off + x];
                        ext_push(t, ce->dev, ce->len, g, g_maxdepth >= 0 ? dirnode : -1, fid);
                    }
                    t->priv_opened += (uint64_t)priv;
                    t->files_cached++;
                    if (g_cache_dir) {
                        crec_push(t, fileid, mtime_ns, (uint64_t)dlen, a, ext_start, hit->ext_count);
                    }
                    if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 0);
                    continue;
                }
            }

            // Open by leaf (dfd is the parent) and extent-scan.
            int ffd = openat(dfd, name, O_RDONLY | O_NONBLOCK);
            if (ffd < 0) {
                if (errno == EACCES || errno == EPERM) {
                    size_t pl = strlen(dirpath), nl = strlen(name);
                    char *full = malloc(pl + 1 + nl + 1);
                    if (full) {
                        memcpy(full, dirpath, pl); full[pl] = '/'; memcpy(full + pl + 1, name, nl + 1);
                        note_denied(full, 0);
                        free(full);
                    }
                }
                continue;
            }
            t->files_opened++;
            scan_shared_file(t, ffd, dlen, g, g_maxdepth >= 0 ? dirnode : -1, next_file_id(t));
            t->priv_opened += (uint64_t)priv;
            close(ffd);
            if (g_cache_dir) {
                crec_push(t, fileid, mtime_ns, (uint64_t)dlen, a, ext_start, (uint32_t)(t->n - ext_start));
            }
            if (g_maxdepth >= 0) rec_push(t, dirnode, a, (uint64_t)dlen, (uint64_t)priv, 0);
        }
    }
    close(dfd);
    if (c_files || c_ddirs) {
        int id = dircloud ? dircloud : cloud_bucket(dirpath, 0, NULL);
        cloud_add(id, c_files, c_dataless, c_ddirs, c_local, c_only);
    }
}

static ThreadOut *g_outs = NULL;
static void *worker(void *arg) {
    ThreadOut *t = arg;
    cloud_thread_guard();
    int low = 0;
    qos_class_t own = qos_class_self();
    DirJob job;
    while (take_job(t->tid, &job)) {
        follow_level(&low, own);
        process_dir(t, job.path, job.group, job.node, job.depth, job.cloud);
        free(job.path);
        finish_job();
    }
    return NULL;
}

// ---------------------------------------------------------------------------
// Union-find over groups (cluster worktrees that clone each other)
// ---------------------------------------------------------------------------
static int g_uf[MAX_GROUPS];
static int uf_find(int x) { while (g_uf[x] != x) { g_uf[x] = g_uf[g_uf[x]]; x = g_uf[x]; } return x; }
static void uf_union(int a, int b) { a = uf_find(a); b = uf_find(b); if (a != b) g_uf[a] = b; }

static int cmp_ext(const void *a, const void *b) {
    const Ext *x = a, *y = b;
    if (x->dev < y->dev) return -1;
    if (x->dev > y->dev) return 1;
    return 0;
}

// ---------------------------------------------------------------------------
// Cluster merge over the sorted extent array.
//
// Run TWICE over the same sorted array:
//   align=0 — raw ranges. The extent scan stops at datalength, so this sums the
//             MAPPED bytes: exact against the extents, but short of what the
//             volume actually spends by each file's sub-block tail slack.
//   align=1 — every range rounded out to an APFS allocation block. That tail
//             slack is recovered, so the total is the ALLOCATED bytes, which is
//             what `du`, `diskutil` and the free-space counter agree on.
// Aligning starts DOWN preserves the sort order, so one qsort feeds both passes.
// ---------------------------------------------------------------------------
typedef struct {
    uint64_t unique_shared, cross_shared;
    /**
     * Bytes in clusters touched by exactly ONE scanned file. Such a block was
     * collected because the file shares with something (fully private files are
     * never opened), yet nothing else inside the scan references it — so the
     * sharing partner lies OUTSIDE the scan root. Subtracting the private bytes
     * of those same files turns this into the outside-shared figure.
     */
    uint64_t single_file;
    uint64_t group_shared[MAX_GROUPS];
} MergeOut;

static int merge_pass(const Ext *all, size_t total_exts, int align, int do_groups, MergeOut *M) {
    memset(M, 0, sizeof *M);

    int gcap = g_ngroups > 0 ? g_ngroups : 1;
    int *seen_epoch = malloc((size_t)gcap * sizeof(int));
    int *dg = malloc((size_t)gcap * sizeof(int));
    if (!seen_epoch || !dg) { perror("malloc groups"); free(seen_epoch); free(dg); return 1; }
    for (int g = 0; g < gcap; g++) seen_epoch[g] = -1;

    // --depth node accounting scratch (epoch-marked, no reset between clusters).
    int   ncap = g_nnodes > 0 ? g_nnodes : 1;
    int  *leaf_seen = NULL, *cov_epoch = NULL, *cov_count = NULL, *leaves = NULL, *touched = NULL;
    if (g_maxdepth >= 0) {
        leaf_seen = malloc((size_t)ncap * sizeof(int));
        cov_epoch = malloc((size_t)ncap * sizeof(int));
        cov_count = malloc((size_t)ncap * sizeof(int));
        leaves    = malloc((size_t)ncap * sizeof(int));
        touched   = malloc((size_t)ncap * sizeof(int));
        if (!leaf_seen || !cov_epoch || !cov_count || !leaves || !touched) { perror("malloc nodes"); return 1; }
        for (int a = 0; a < ncap; a++) { leaf_seen[a] = -1; cov_epoch[a] = -1; }
    }

    #define RSTART(x) (align ? ((x).dev & ~(BLK - 1)) : (x).dev)
    #define REND(x)   (align ? (((x).dev + (x).len + BLK - 1) & ~(BLK - 1)) : (x).dev + (x).len)

    size_t i = 0;
    int epoch = 0;
    while (i < total_exts) {
        uint64_t cs = RSTART(all[i]), ce = REND(all[i]);
        size_t j = i + 1;
        while (j < total_exts && RSTART(all[j]) < ce) {
            uint64_t en = REND(all[j]);
            if (en > ce) ce = en;
            j++;
        }
        uint64_t clen = ce - cs;
        M->unique_shared += clen;

        uint32_t f0 = all[i].file;
        int single_file = 1;
        for (size_t k = i + 1; k < j; k++) {
            if (all[k].file != f0) { single_file = 0; break; }
        }
        if (single_file) M->single_file += clen;

        // Distinct groups touching this cluster, in first-appearance order.
        int ndg = 0;
        for (size_t k = i; k < j; k++) {
            int g = all[k].group;
            if (g >= 0 && g < g_ngroups && seen_epoch[g] != epoch) {
                seen_epoch[g] = epoch;
                dg[ndg++] = g;
            }
        }
        if (ndg > 1) {
            // Ascending order → stable clone-cluster ids (parity with the old mask).
            for (int a = 1; a < ndg; a++) {
                int v = dg[a], b = a - 1;
                while (b >= 0 && dg[b] > v) { dg[b + 1] = dg[b]; b--; }
                dg[b + 1] = v;
            }
            M->cross_shared += clen;
            int first = dg[0];
            for (int m = 0; m < ndg; m++) {
                M->group_shared[dg[m]] += clen;
                if (m > 0 && do_groups) uf_union(first, dg[m]);
            }
        }

        // --depth: credit clen to every tree node whose subtree touches this cluster.
        // A node is "cross" if only SOME (not all) distinct leaves are under it.
        if (g_maxdepth >= 0) {
            int nleaf = 0, ntouch = 0;
            for (size_t k = i; k < j; k++) {
                int nd = all[k].node;
                if (nd >= 0 && nd < g_nnodes && leaf_seen[nd] != epoch) {
                    leaf_seen[nd] = epoch;
                    leaves[nleaf++] = nd;
                }
            }
            for (int li = 0; li < nleaf; li++) {
                for (int a = leaves[li]; a >= 0; a = g_nodes[a].parent) {
                    if (cov_epoch[a] != epoch) { cov_epoch[a] = epoch; cov_count[a] = 0; touched[ntouch++] = a; }
                    cov_count[a]++;
                }
            }
            for (int ti = 0; ti < ntouch; ti++) {
                int a = touched[ti];
                if (align) {
                    g_nodes[a].unique_shared_alloc += clen;
                    if (cov_count[a] < nleaf) g_nodes[a].cross_alloc += clen;
                } else {
                    g_nodes[a].unique_shared += clen;
                    if (cov_count[a] < nleaf) g_nodes[a].cross += clen;
                }
            }
        }
        epoch++;
        i = j;
    }

    #undef RSTART
    #undef REND

    free(seen_epoch);
    free(dg);
    if (g_maxdepth >= 0) { free(leaf_seen); free(cov_epoch); free(cov_count); free(leaves); free(touched); }
    return 0;
}

// ---------------------------------------------------------------------------
// Computed result
// ---------------------------------------------------------------------------
typedef struct {
    uint64_t naive, unique, shared, cross_shared, priv_sum;
    uint64_t unique_alloc;                  // same dedup, block-aligned (what the disk loses)
    uint64_t outside_shared;                // blocks also referenced by files OUTSIDE the scan root
    uint64_t apparent, sparse_extra, sparse_files;
    uint64_t compressed_files, compressed_logical, compressed_alloc;
    uint64_t files_listed, files_accounted, files_opened, files_cached, extents;
    int      threads;
    double   pct;
    uint64_t group_shared[MAX_GROUPS];
} Result;

static double now_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return ts.tv_sec + ts.tv_nsec / 1e9;
}

/**
 * Collect every mount point inside `target` that belongs to a DIFFERENT
 * filesystem, so the walk can prune them by path without ever opening them.
 */
static void reset_foreign_mounts(void) {
    for (int i = 0; i < g_nforeign; i++) { free(g_foreign_mounts[i]); g_foreign_mounts[i] = NULL; }
    g_nforeign = 0;
}

/** Append `target`'s foreign mounts to the list, keeping what is already there.
 *  --bigfiles takes many roots in one pass, so each one contributes. */
static void add_foreign_mounts(const char *target) {
    struct statfs root;
    if (statfs(target, &root) < 0) return;

    struct statfs *mnts = NULL;
    int n = getmntinfo(&mnts, MNT_NOWAIT);
    size_t tlen = strlen(target);
    while (tlen > 1 && target[tlen - 1] == '/') tlen--;

    // Only a scan rooted at (or inside) the Data volume sees firmlinked mount paths.
    const char *DATA = "/System/Volumes/Data";
    size_t dlen_ = strlen(DATA);
    int firmlink_root = strncmp(target, DATA, dlen_) == 0 && (target[dlen_] == '\0' || target[dlen_] == '/');

    for (int i = 0; i < n && g_nforeign < MAX_FOREIGN_MOUNTS; i++) {
        const char *mp = mnts[i].f_mntonname;
        if (mnts[i].f_fsid.val[0] == root.f_fsid.val[0] &&
            mnts[i].f_fsid.val[1] == root.f_fsid.val[1]) continue;   // same filesystem

        // Spelling 1: the mount path as reported, when it sits inside the scan root.
        // A root of "/" has tlen 1. `mp[tlen] == '/'` then asks whether the second
        // character is a slash, so `/Volumes/Backup` (second character `V`) looks
        // outside the root and the walk counts another volume. Every other absolute
        // mount is inside "/"; every longer root still needs the boundary slash, so
        // `/Users` does not swallow `/UsersExtra`.
        int inside = tlen == 1 && target[0] == '/'
            ? mp[0] == '/' && mp[1] != '\0'
            : strncmp(mp, target, tlen) == 0 && mp[tlen] == '/';
        if (inside) {
            char *c = strdup(mp);
            if (c) g_foreign_mounts[g_nforeign++] = c;
        }

        // Spelling 2: <target><mp>, but ONLY under the Data volume. macOS firmlinks
        // /Users, /Library, /private … from /System/Volumes/Data, so the mount table
        // records OrbStack's NFS export as /Users/Martin/OrbStack while a scan rooted
        // at /System/Volumes/Data reaches the very same directory as
        // /System/Volumes/Data/Users/Martin/OrbStack. Spelling 1 never matches that,
        // so without this the whole-volume scan walks straight into the NFS export.
        if (!inside && firmlink_root && strcmp(mp, "/") != 0 && mp[0] == '/' &&
            g_nforeign < MAX_FOREIGN_MOUNTS) {
            size_t mlen = strlen(mp);
            char *c = malloc(tlen + mlen + 1);
            if (c) {
                memcpy(c, target, tlen);
                memcpy(c + tlen, mp, mlen + 1);
                g_foreign_mounts[g_nforeign++] = c;
            }
        }
    }
}

static void collect_foreign_mounts(const char *target) {
    reset_foreign_mounts();
    add_foreign_mounts(target);
}

/** The attribute set every getattrlistbulk call requests. See the layout note above. */
static void setup_attrlist(void) {
    memset(&g_al, 0, sizeof g_al);
    g_al.bitmapcount = ATTR_BIT_MAP_COUNT;
    g_al.commonattr  = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE |
                       ATTR_CMN_MODTIME | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
    g_al.fileattr    = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE | ATTR_FILE_DATALENGTH;
    g_al.forkattr    = ATTR_CMNEXT_PRIVATESIZE;
    g_alopt = FSOPT_PACK_INVAL_ATTRS | FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW;
}

/** Fused parallel walk + inline extent scan. Leaves g_outs for the caller to drain. */
static void spawn_walk(const char *target, int nthreads, int rootnode) {
    setup_attrlist();
    collect_foreign_mounts(target);
    g_walk_threads = nthreads > 0 ? nthreads : 1;
    g_outs = calloc(nthreads, sizeof(ThreadOut));
    if (!g_outs) { perror("calloc walk"); exit(1); }
    for (int i = 0; i < nthreads; i++) g_outs[i].tid = i;
    q_push(strdup(target), -1, rootnode, 0, root_domain_bucket(target));
    run_workers(nthreads, worker, (char *)g_outs, sizeof(ThreadOut));
}

// ---------------------------------------------------------------------------
// Extent cache I/O. One file per volume under the caller-supplied directory, so
// a single cache serves every scan root on that volume (fileids are volume-wide).
// ---------------------------------------------------------------------------
static void cache_open(const char *target) {
    g_cache_map = NULL; g_cache_map_len = 0;
    g_cache_ents = NULL; g_cache_exts = NULL;
    g_cache_nents = 0; g_cache_nexts = 0;
    if (!g_cache_dir) return;

    struct statfs sfs;
    if (statfs(target, &sfs) < 0) { g_cache_dir = NULL; return; }
    g_fsid = ((uint64_t)(uint32_t)sfs.f_fsid.val[0] << 32) | (uint32_t)sfs.f_fsid.val[1];
    snprintf(g_cache_file, sizeof g_cache_file, "%s/extents-%016llx.bin",
             g_cache_dir, (unsigned long long)g_fsid);

    if (!g_cache_read) return;

    int fd = open(g_cache_file, O_RDONLY);
    if (fd < 0) return;
    struct stat st;
    if (fstat(fd, &st) < 0 || (size_t)st.st_size < sizeof(CacheHeader)) { close(fd); return; }

    void *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (map == MAP_FAILED) return;

    const CacheHeader *h = map;

    // Bound each count against the space that is actually there, DIVIDING the
    // available bytes into elements rather than multiplying the counts out.
    // Multiplying first wraps a 64-bit size_t — nrecs = 2^60 makes
    // nrecs * sizeof(CacheEnt) exactly 0, so a "total > st_size" test passes and
    // cache_lookup then binary-searches 2^60 entries across a 280-byte mapping
    // (verified: SIGSEGV, exit 139). Division cannot overflow.
    size_t avail = (size_t)st.st_size - sizeof(CacheHeader);
    if (h->magic != CACHE_MAGIC || h->version != CACHE_VERSION || h->fsid != g_fsid ||
        !range_within(0, h->nrecs, avail / sizeof(CacheEnt))) {
        munmap(map, (size_t)st.st_size);
        return;
    }

    // Safe to scale now: nrecs is known to fit, so this cannot wrap or underflow.
    size_t after_ents = avail - (size_t)h->nrecs * sizeof(CacheEnt);
    if (!range_within(0, h->nexts, after_ents / sizeof(CacheExt))) {
        munmap(map, (size_t)st.st_size);
        return;
    }

    g_cache_map = map;
    g_cache_map_len = (size_t)st.st_size;
    g_cache_ents = (const CacheEnt *)((const char *)map + sizeof(CacheHeader));
    g_cache_exts = (const CacheExt *)(g_cache_ents + h->nrecs);
    g_cache_nents = h->nrecs;
    g_cache_nexts = h->nexts;
}

static void cache_close(void) {
    if (g_cache_map) munmap(g_cache_map, g_cache_map_len);
    g_cache_map = NULL; g_cache_map_len = 0;
    g_cache_ents = NULL; g_cache_exts = NULL;
    g_cache_nents = 0; g_cache_nexts = 0;
}

// A record staged for the new cache file. Its extents live either in one of this
// run's thread arrays (stride sizeof(Ext)) or in the previous mmap'd cache
// (stride sizeof(CacheExt)) — exactly one of the two pointers is set.
typedef struct {
    CacheEnt        ent;
    const Ext      *from_scan;
    const CacheExt *from_old;
} PendEnt;

static int cmp_pend(const void *a, const void *b) {
    const PendEnt *x = a, *y = b;
    if (x->ent.fileid < y->ent.fileid) return -1;
    if (x->ent.fileid > y->ent.fileid) return 1;
    return 0;
}

static int cmp_pend_recency(const void *a, const void *b) {
    const PendEnt *x = a, *y = b;
    if (x->ent.last_seen > y->ent.last_seen) return -1;   // newest first
    if (x->ent.last_seen < y->ent.last_seen) return 1;
    return 0;
}

/**
 * Merge this run's records with whatever the previous cache still holds and
 * rewrite the file. Written to a temp path then rename(2)'d, so a killed scan
 * can never leave a half-written cache behind.
 *
 * Must run BEFORE the thread extent arrays are freed — the records point into them.
 */
static void cache_write(int nthreads) {
    if (!g_cache_dir || g_cache_file[0] == '\0') return;

    size_t nnew = 0, opened = 0;
    for (int i = 0; i < nthreads; i++) {
        nnew += g_outs[i].ncrecs;
        opened += g_outs[i].files_opened;
    }

    // A miss always leads to an open(), so zero opens means every record we would
    // write is already on disk byte-for-byte. Skip the rewrite: on a fully warm
    // repeat scan this saves rewriting tens of MB to learn nothing. The cost is
    // that `last_seen` is not refreshed, which only matters once the cache is over
    // CACHE_MAX_RECS and eviction starts caring about recency.
    if (opened == 0 && g_cache_nents > 0) return;

    size_t cap = nnew + (size_t)g_cache_nents;
    PendEnt *pend = malloc((cap ? cap : 1) * sizeof(PendEnt));
    if (!pend) return;

    uint32_t now = (uint32_t)time(NULL);
    size_t n = 0;
    for (int i = 0; i < nthreads; i++) {
        for (size_t r = 0; r < g_outs[i].ncrecs; r++) {
            const CacheRec *cr = &g_outs[i].crecs[r];
            pend[n].ent.fileid    = cr->fileid;
            pend[n].ent.mtime_ns  = cr->mtime_ns;
            pend[n].ent.dlen      = cr->dlen;
            pend[n].ent.alloc     = cr->alloc;
            pend[n].ent.ext_off   = 0;
            pend[n].ent.ext_count = cr->ext_count;
            pend[n].ent.last_seen = now;
            pend[n].from_scan     = g_outs[i].exts + cr->ext_start;
            pend[n].from_old      = NULL;
            n++;
        }
    }

    // Sort by fileid and collapse hardlink duplicates (one inode, many dentries).
    qsort(pend, n, sizeof(PendEnt), cmp_pend);
    size_t uniq = 0;
    for (size_t i = 0; i < n; i++) {
        if (uniq > 0 && pend[uniq - 1].ent.fileid == pend[i].ent.fileid) continue;
        pend[uniq++] = pend[i];
    }
    n = uniq;

    // Carry over previous entries this run never saw — they belong to scan roots
    // outside this one, and dropping them would make the cache root-scoped.
    size_t oi = 0, ni = 0, merged = n;
    while (oi < g_cache_nents) {
        uint64_t fid = g_cache_ents[oi].fileid;
        while (ni < n && pend[ni].ent.fileid < fid) ni++;
        if (ni < n && pend[ni].ent.fileid == fid) { oi++; continue; }
        // Carrying a record over means reading its extents back out of the old
        // mapping, so it needs the same bound cache_lookup applies. Nothing had
        // checked this one: a forged ext_off reached the fwrite loop below and
        // read outside the mapping even when the header itself was consistent.
        if (!range_within(g_cache_ents[oi].ext_off, g_cache_ents[oi].ext_count, g_cache_nexts)) { oi++; continue; }

        pend[merged].ent = g_cache_ents[oi];
        pend[merged].ent.ext_off = 0;
        pend[merged].from_scan = NULL;
        pend[merged].from_old = &g_cache_exts[g_cache_ents[oi].ext_off];
        merged++;
        oi++;
    }
    n = merged;

    // Over the cap, keep the most recently seen records (this run's are all `now`).
    if (n > CACHE_MAX_RECS) {
        qsort(pend, n, sizeof(PendEnt), cmp_pend_recency);
        n = CACHE_MAX_RECS;
    }
    qsort(pend, n, sizeof(PendEnt), cmp_pend);

    uint64_t total_exts = 0;
    for (size_t i = 0; i < n; i++) {
        pend[i].ent.ext_off = total_exts;
        total_exts += pend[i].ent.ext_count;
    }

    char tmp[4200];
    snprintf(tmp, sizeof tmp, "%s.tmp.%d", g_cache_file, (int)getpid());
    FILE *f = fopen(tmp, "wb");
    if (!f) { free(pend); return; }

    CacheHeader h = { CACHE_MAGIC, CACHE_VERSION, 0, g_fsid, (uint64_t)n, total_exts };
    int ok = fwrite(&h, sizeof h, 1, f) == 1;
    for (size_t i = 0; i < n && ok; i++) ok = fwrite(&pend[i].ent, sizeof(CacheEnt), 1, f) == 1;
    for (size_t i = 0; i < n && ok; i++) {
        for (uint32_t x = 0; x < pend[i].ent.ext_count && ok; x++) {
            CacheExt ce;
            if (pend[i].from_scan) {
                ce.dev = pend[i].from_scan[x].dev;
                ce.len = pend[i].from_scan[x].len;
            } else {
                ce = pend[i].from_old[x];
            }
            ok = fwrite(&ce, sizeof ce, 1, f) == 1;
        }
    }
    int closed = fclose(f) == 0;
    if (ok && closed) {
        rename(tmp, g_cache_file);
    } else {
        unlink(tmp);
        fprintf(stderr, "clonesize: failed to write extent cache %s\n", g_cache_file);
    }
    free(pend);
}

// Runs the full scan; fills *R. Returns 0 on success.
static int run_scan(const char *target, Result *R) {
    memset(R, 0, sizeof *R);

    int nthreads = resolve_threads(0);

    double t0 = now_s();

    cache_open(target);

    // --depth: root is node 0 (depth 0). Files loose in the root belong to it.
    int rootnode = (g_maxdepth >= 0) ? intern_node(-1, target, 0) : -1;
    spawn_walk(target, nthreads, rootnode);

    double t1 = now_s();

    // Before the merge frees the thread extent arrays the records point into.
    cache_write(nthreads);
    cache_close();

    // Merge thread outputs.
    size_t total_exts = 0;
    uint64_t naive = 0, unique_private = 0, unique_private_alloc = 0, priv_sum = 0;
    uint64_t apparent = 0, sparse_extra = 0, sparse_files = 0;
    uint64_t files_listed = 0, files_accounted = 0, files_opened = 0, files_cached = 0, priv_opened = 0;
    for (int i = 0; i < nthreads; i++) {
        total_exts           += g_outs[i].n;
        files_cached         += g_outs[i].files_cached;
        priv_opened          += g_outs[i].priv_opened;
        free(g_outs[i].crecs);
        naive                += g_outs[i].naive;
        unique_private       += g_outs[i].unique_private;
        unique_private_alloc += g_outs[i].unique_private_alloc;
        priv_sum             += g_outs[i].priv_sum;
        apparent             += g_outs[i].apparent;
        sparse_extra         += g_outs[i].sparse_extra;
        sparse_files         += g_outs[i].sparse_files;
        R->compressed_files += g_outs[i].compressed_files;
        R->compressed_logical += g_outs[i].compressed_logical;
        R->compressed_alloc += g_outs[i].compressed_alloc;
        files_listed         += g_outs[i].files_listed;
        files_accounted      += g_outs[i].files_accounted;
        files_opened         += g_outs[i].files_opened;
        for (int g = 0; g < g_ngroups; g++) {
            g_group_naive[g]   += g_outs[i].group_naive[g];
            g_group_files[g]   += g_outs[i].group_files[g];
            g_group_private[g] += g_outs[i].group_private[g];
        }
        // --depth: accumulate per-leaf-node naive/files/priv/private-unique/sparse.
        for (size_t r = 0; r < g_outs[i].nrecs; r++) {
            FileRec *fr = &g_outs[i].recs[r];
            Node *nd = &g_nodes[fr->node];
            nd->naive    += fr->alloc;
            nd->files    += 1;
            nd->priv     += fr->priv;
            nd->apparent += fr->dlen;
            if (!(fr->is_private & 2) && fr->dlen > fr->alloc) {
                nd->sparse_extra += fr->dlen - fr->alloc;
                nd->sparse_files++;
            }
            if (fr->is_private & 1) {
                nd->private_dlen  += (fr->is_private & 2) ? fr->alloc : fr->dlen;
                nd->private_alloc += fr->alloc;
            }
        }
        free(g_outs[i].recs);
    }

    Ext *all = malloc((total_exts ? total_exts : 1) * sizeof(Ext));
    if (!all) { perror("malloc merge"); return 1; }
    size_t k = 0;
    for (int i = 0; i < nthreads; i++) {
        if (g_outs[i].n) memcpy(all + k, g_outs[i].exts, g_outs[i].n * sizeof(Ext));
        k += g_outs[i].n;
        free(g_outs[i].exts);
    }
    free(g_outs); g_outs = NULL;

    double t2 = now_s();

    // Sort by device offset, merge overlapping clusters. For each merged cluster,
    // collect its DISTINCT groups by scanning the cluster's own extents. This
    // replaces the old uint64 group bitmask (which capped groups at 64 and made a
    // scan root with >64 immediate children fold everything past the 63rd into one
    // bogus overflow bucket) — there is no 64-group limit here.
    qsort(all, total_exts, sizeof(Ext), cmp_ext);
    for (int i = 0; i < MAX_GROUPS; i++) g_uf[i] = i;

    MergeOut mapped, alloced;
    if (merge_pass(all, total_exts, 0, 1, &mapped) != 0) { free(all); return 1; }
    if (merge_pass(all, total_exts, 1, 0, &alloced) != 0) { free(all); return 1; }
    free(all);

    // --depth: roll naive/files/priv/private-unique/apparent up to ancestors (child
    // id > parent id, since a parent interns its children — descending id = children first).
    if (g_maxdepth >= 0) {
        for (int a = g_nnodes - 1; a > 0; a--) {
            int par = g_nodes[a].parent;
            if (par < 0) continue;
            g_nodes[par].naive         += g_nodes[a].naive;
            g_nodes[par].files         += g_nodes[a].files;
            g_nodes[par].priv          += g_nodes[a].priv;
            g_nodes[par].private_dlen  += g_nodes[a].private_dlen;
            g_nodes[par].private_alloc += g_nodes[a].private_alloc;
            g_nodes[par].apparent      += g_nodes[a].apparent;
            g_nodes[par].sparse_extra  += g_nodes[a].sparse_extra;
            g_nodes[par].sparse_files  += g_nodes[a].sparse_files;
        }
    }

    double t3 = now_s();

    uint64_t unique = unique_private + mapped.unique_shared;
    uint64_t unique_alloc = unique_private_alloc + alloced.unique_shared;
    // `naive` is allocated bytes (st_blocks), so the sharing figure must be
    // taken against the allocated unique, not the mapped one: the gap between
    // those two is per-file tail-block slack, which is not clone sharing.
    uint64_t shared = (naive > unique_alloc) ? naive - unique_alloc : 0;

    R->naive = naive;
    R->unique = unique;
    R->unique_alloc = unique_alloc;
    // Single-file clusters hold both the file's own private blocks and the blocks
    // it shares with something outside the scan; privatesize separates the two.
    R->outside_shared = alloced.single_file > priv_opened ? alloced.single_file - priv_opened : 0;
    R->apparent = apparent;
    R->sparse_extra = sparse_extra;
    R->sparse_files = sparse_files;
    R->shared = shared;
    R->cross_shared = mapped.cross_shared;
    R->priv_sum = priv_sum;
    R->files_listed = files_listed;
    R->files_accounted = files_accounted;
    R->files_opened = files_opened;
    R->files_cached = files_cached;
    R->extents = total_exts;
    R->threads = g_active_peak;
    R->pct = naive ? 100.0 * (double)shared / (double)naive : 0.0;
    memcpy(R->group_shared, mapped.group_shared, sizeof mapped.group_shared);

    if (g_profile) {
        fprintf(stderr,
            "[profile] walk+scan %.3fs · merge %.3fs · sort+cluster %.3fs · total %.3fs "
            "(opened %llu/%llu files, %llu extents)\n",
            t1 - t0, t2 - t1, t3 - t2, t3 - t0,
            (unsigned long long)files_opened, (unsigned long long)files_accounted,
            (unsigned long long)total_exts);
    }
    return 0;
}

// Build a node's full path (root name + basenames of the ancestor chain) into buf.
static void node_path(int a, char *buf, size_t cap) {
    int chain[4096]; int n = 0;
    for (int x = a; x >= 0 && n < 4096; x = g_nodes[x].parent) chain[n++] = x;
    size_t len = 0;
    for (int k = n - 1; k >= 0; k--) {
        const char *nm = g_nodes[chain[k]].name;
        int need = snprintf(buf + len, len < cap ? cap - len : 0,
                            "%s%s", (k == n - 1) ? "" : "/", nm);
        if (need > 0) len += (size_t)need;
    }
}

// ---------------------------------------------------------------------------
// JSON output (used by the CLI --format json AND the bun:ffi dylib entry)
// ---------------------------------------------------------------------------

// Escape a filesystem string into a JSON string body (no surrounding quotes).
// Returns a malloc'd buffer the caller frees. macOS names may contain any byte
// except '/' and NUL, so '"' / '\\' / control chars must be escaped or the
// emitted JSON is invalid and SafeJSON.parse aborts the whole scan.
static char *json_escape(const char *s) {
    size_t n = strlen(s);
    char *o = malloc(n * 6 + 1);   // worst case \u00XX per byte
    if (!o) { perror("malloc json_escape"); exit(1); }
    size_t k = 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        switch (c) {
            case '"':  o[k++] = '\\'; o[k++] = '"';  break;
            case '\\': o[k++] = '\\'; o[k++] = '\\'; break;
            case '\n': o[k++] = '\\'; o[k++] = 'n';  break;
            case '\r': o[k++] = '\\'; o[k++] = 'r';  break;
            case '\t': o[k++] = '\\'; o[k++] = 't';  break;
            default:
                if (c < 0x20) { k += (size_t)snprintf(o + k, 7, "\\u%04x", c); }
                else          { o[k++] = (char)c; }
        }
    }
    o[k] = '\0';
    return o;
}

static char *format_json(const char *target, const Result *R) {
    size_t cap = 8192 + (size_t)g_ngroups * 256 + (size_t)g_nnodes * 640;
    char *out = malloc(cap);
    size_t len = 0;
    #define EMIT(...) do { \
        int need = snprintf(out + len, cap - len, __VA_ARGS__); \
        if (need < 0) return out; \
        if ((size_t)need >= cap - len) { cap = (cap + need) * 2; out = realloc(out, cap); \
            need = snprintf(out + len, cap - len, __VA_ARGS__); } \
        len += need; \
    } while (0)

    EMIT("{\n");
    char *tesc = json_escape(target);
    EMIT("  \"path\": \"%s\",\n", tesc);
    free(tesc);
    EMIT("  \"files_scanned\": %llu,\n", (unsigned long long)R->files_accounted);
    EMIT("  \"files_listed\": %llu,\n", (unsigned long long)R->files_listed);
    EMIT("  \"files_opened\": %llu,\n", (unsigned long long)R->files_opened);
    EMIT("  \"files_cached\": %llu,\n", (unsigned long long)R->files_cached);
    EMIT("  \"extents\": %llu,\n", (unsigned long long)R->extents);
    EMIT("  \"threads\": %d,\n", R->threads);
    EMIT("  \"naive_bytes\": %llu,\n", (unsigned long long)R->naive);
    EMIT("  \"unique_bytes\": %llu,\n", (unsigned long long)R->unique);
    EMIT("  \"unique_allocated_bytes\": %llu,\n", (unsigned long long)R->unique_alloc);
    EMIT("  \"outside_shared_bytes\": %llu,\n", (unsigned long long)R->outside_shared);
    EMIT("  \"apparent_bytes\": %llu,\n", (unsigned long long)R->apparent);
    EMIT("  \"sparse_bytes\": %llu,\n", (unsigned long long)R->sparse_extra);
    EMIT("  \"sparse_files\": %llu,\n", (unsigned long long)R->sparse_files);
    EMIT("  \"compressed\": {\"files\": %llu, \"logical_bytes\": %llu, \"allocated_bytes\": %llu},\n",
         (unsigned long long)R->compressed_files, (unsigned long long)R->compressed_logical,
         (unsigned long long)R->compressed_alloc);
    EMIT("  \"shared_bytes\": %llu,\n", (unsigned long long)R->shared);
    EMIT("  \"shared_pct\": %.2f,\n", R->pct);
    EMIT("  \"cross_group_shared_bytes\": %llu,\n", (unsigned long long)R->cross_shared);
    EMIT("  \"private_sum_bytes\": %llu,\n", (unsigned long long)R->priv_sum);
    EMIT("  \"denied_dirs\": %llu,\n", (unsigned long long)g_denied_dirs);
    EMIT("  \"denied_files\": %llu,\n", (unsigned long long)g_denied_files);
    EMIT("  \"skipped_cloud\": [");
    for (int c = 0; c < g_ncloud; c++) {
        char *cesc = json_escape(g_cloud_roots[c]);
        EMIT("%s\"%s\"", c ? ", " : "", cesc);
        free(cesc);
    }
    EMIT("],\n");
    EMIT("  \"skipped_mounts\": [");
    for (int m = 0; m < g_nforeign; m++) {
        char *mesc = json_escape(g_foreign_mounts[m]);
        EMIT("%s\"%s\"", m ? ", " : "", mesc);
        free(mesc);
    }
    EMIT("],\n");
    EMIT("  \"denied_paths\": [");
    for (int d = 0; d < g_denied_kept; d++) {
        char *desc = json_escape(g_denied_paths[d]);
        EMIT("%s\"%s\"", d ? ", " : "", desc);
        free(desc);
    }
    EMIT("],\n");
    char *cj = cloud_json();
    EMIT("  \"cloud_backed\": %s,\n", cj);
    free(cj);
    if (g_mtime_min)
        EMIT("  \"changed_since\": %llu,\n", (unsigned long long)g_mtime_min);
    EMIT("  \"groups\": [\n");
    int emitted = 0;
    for (int g = 0; g < g_ngroups; g++) {
        uint64_t gn = g_group_naive[g];
        if (gn == 0) continue;
        int more = 0;
        for (int h = g + 1; h < g_ngroups; h++) if (g_group_naive[h]) { more = 1; break; }
        double gsh = 100.0 * (double)R->group_shared[g] / (double)gn;
        int flagged = (R->group_shared[g] >= (uint64_t)(g_clone_pct * (double)gn)) && R->group_shared[g] > 0;
        char *gesc = json_escape(g_group_names[g]);
        EMIT("    {\"name\": \"%s\", \"naive_bytes\": %llu, \"files\": %llu, "
             "\"cross_group_shared_bytes\": %llu, \"shared_pct\": %.2f, "
             "\"clone_cluster\": %d, \"clone_flagged\": %s",
             gesc, (unsigned long long)gn,
             (unsigned long long)g_group_files[g],
             (unsigned long long)R->group_shared[g], gsh,
             uf_find(g), flagged ? "true" : "false");
        free(gesc);
        EMIT(", \"private_bytes\": %llu", (unsigned long long)g_group_private[g]);
        EMIT("}%s\n", more ? "," : "");
        emitted++;
    }
    (void)emitted;
    EMIT("  ]");

    // --depth: flat nodes[] tree (each dir to depth N). unique = shared-extent
    // unique + rolled-up private bytes; cross = bytes shared OUTSIDE the subtree.
    if (g_maxdepth >= 0) {
        EMIT(",\n  \"depth\": %d,\n  \"nodes\": [\n", g_maxdepth);
        char pbuf[8192];
        int nfirst = 1;
        for (int a = 0; a < g_nnodes; a++) {
            Node *nd = &g_nodes[a];
            if (nd->naive < g_min_blocks) continue;
            uint64_t u = nd->unique_shared + nd->private_dlen;
            uint64_t ua = nd->unique_shared_alloc + nd->private_alloc;
            // Deleting the subtree frees at least Σ per-file private bytes (blocks
            // exclusive volume-wide) and at most its allocated unique minus what it
            // shares with dirs outside itself.
            uint64_t ceil_free = ua > nd->cross_alloc ? ua - nd->cross_alloc : 0;
            double xpct = nd->naive ? 100.0 * (double)nd->cross / (double)nd->naive : 0.0;
            int flagged = (nd->cross >= (uint64_t)(g_clone_pct * (double)nd->naive)) && nd->cross > 0;
            node_path(a, pbuf, sizeof pbuf);
            char *pesc = json_escape(pbuf);
            EMIT("%s    {\"path\": \"%s\", \"depth\": %d, \"parent\": %d, \"naive_bytes\": %llu, "
                 "\"unique_bytes\": %llu, \"unique_allocated_bytes\": %llu, \"cross_shared_bytes\": %llu, "
                 "\"cross_shared_allocated_bytes\": %llu, \"shared_pct\": %.2f, "
                 "\"files\": %llu, \"clone_flagged\": %s, \"private_bytes\": %llu, "
                 "\"freeable_floor_bytes\": %llu, \"freeable_ceiling_bytes\": %llu, "
                 "\"apparent_bytes\": %llu, \"sparse_bytes\": %llu, \"sparse_files\": %llu",
                 nfirst ? "" : ",\n", pesc, nd->depth, nd->parent, (unsigned long long)nd->naive,
                 (unsigned long long)u, (unsigned long long)ua, (unsigned long long)nd->cross,
                 (unsigned long long)nd->cross_alloc, xpct,
                 (unsigned long long)nd->files, flagged ? "true" : "false",
                 (unsigned long long)nd->priv,
                 (unsigned long long)nd->priv, (unsigned long long)ceil_free,
                 (unsigned long long)nd->apparent, (unsigned long long)nd->sparse_extra,
                 (unsigned long long)nd->sparse_files);
            free(pesc);
            EMIT("}");
            nfirst = 0;
        }
        EMIT("\n  ]");
    }
    EMIT("\n}\n");
    #undef EMIT
    return out;
}

// ---------------------------------------------------------------------------
// Human output (CLI only)
// ---------------------------------------------------------------------------
static void print_human(const char *target, const Result *R, int quiet) {
    const double MB = 1024.0 * 1024.0, GB = MB * 1024.0;
    #define HUM(b) ((b) >= (uint64_t)(GB) ? (b)/GB : (b)/MB), ((b) >= (uint64_t)(GB) ? "GB" : "MB")
    printf("Path:            %s\n", target);
    printf("Files scanned:   %llu (of %llu listed, %llu opened, %llu cached)  •  %d threads\n",
           (unsigned long long)R->files_accounted, (unsigned long long)R->files_listed,
           (unsigned long long)R->files_opened, (unsigned long long)R->files_cached, R->threads);
    printf("Naive (du-like): %8.1f %s   %llu bytes\n", HUM(R->naive), (unsigned long long)R->naive);
    printf("Unique mapped:   %8.1f %s   %llu bytes\n", HUM(R->unique), (unsigned long long)R->unique);
    printf("Unique on disk:  %8.1f %s   %llu bytes (allocated blocks)\n",
           HUM(R->unique_alloc), (unsigned long long)R->unique_alloc);
    printf("Shared (CoW):    %8.1f %s   (%.1f%% of naive collapses to shared blocks)\n",
           HUM(R->shared), R->pct);
    printf("Tail slack:      %8.1f %s   (allocation rounding inside unique files, not sharing)\n",
           HUM(R->unique_alloc - R->unique));
    printf("Cross-worktree:  %8.1f %s   (shared across marked dirs)\n", HUM(R->cross_shared));
    printf("Deleting frees:  %8.1f %s   (>= this — per-file blocks private volume-wide)\n",
           HUM(R->priv_sum));
    if (R->outside_shared)
        printf("Shared OUTSIDE:  %8.1f %s   (blocks also referenced by files outside this scan root)\n",
               HUM(R->outside_shared));
    if (R->sparse_files)
        printf("Sparse:          %8.1f %s   apparent in %llu sparse file(s) never written to disk\n",
               HUM(R->sparse_extra), (unsigned long long)R->sparse_files);
    if (g_ncloud)
        printf("Cloud skipped:   %d provider root(s) not walked (placeholders, and reading them can download)\n",
               g_ncloud);
    {
        uint64_t cf, cd, cdd, cl, co;
        cloud_totals(&cf, &cd, &cdd, &cl, &co);
        if (cf || cdd)
            printf("Cloud-backed:    %llu file(s) %s (%.1f %s local, %.1f %s cloud-only in %llu dataless file(s))\n",
                   (unsigned long long)cf, g_skip_cloud ? "measured by stat only, not opened" : "opened (--include-cloud)",
                   HUM(cl), HUM(co), (unsigned long long)cd);
    }
    if (g_denied_dirs || g_denied_files)
        printf("UNREADABLE:      %llu dir(s), %llu file(s) skipped — totals above are INCOMPLETE\n",
               (unsigned long long)g_denied_dirs, (unsigned long long)g_denied_files);

    if (!quiet && g_ngroups > 0) {
        printf("\nMarked directories (immediate children — worktrees/top-level dirs):\n");
        printf("  %-32s %10s %8s %10s %7s  %s\n", "dir", "naive", "files", "xshared", "share%", "clone-cluster");
        for (int g = 0; g < g_ngroups; g++) {
            uint64_t gn = g_group_naive[g];
            if (gn == 0) continue;
            double gsh = 100.0 * (double)R->group_shared[g] / (double)gn;
            int flagged = (R->group_shared[g] >= (uint64_t)(g_clone_pct * (double)gn)) && R->group_shared[g] > 0;
            char nb[32], xb[32];
            snprintf(nb, sizeof nb, "%.1f%s", HUM(gn));
            snprintf(xb, sizeof xb, "%.1f%s", HUM(R->group_shared[g]));
            int members = 0, root = uf_find(g);
            for (int h = 0; h < g_ngroups; h++) if (g_group_naive[h] && uf_find(h) == root) members++;
            char cl[48];
            if (members > 1) snprintf(cl, sizeof cl, "#%d (%d dirs)%s", root, members, flagged ? " ★clone" : "");
            else snprintf(cl, sizeof cl, "-");
            char nm[33];
            snprintf(nm, sizeof nm, "%.32s", g_group_names[g]);
            printf("  %-32s %10s %8llu %10s %6.1f%%  %s\n",
                   nm, nb, (unsigned long long)g_group_files[g], xb, gsh, cl);
        }
        printf("\n★clone = >=%.0f%% of this dir's bytes are shared with another marked dir (it's largely a clone).\n",
               g_clone_pct * 100.0);
    }

    if (g_denied_kept > 0) {
        printf("\nUnreadable (permission denied) — re-run these as root to close the gap:\n");
        for (int d = 0; d < g_denied_kept; d++) printf("  %s\n", g_denied_paths[d]);
        if ((uint64_t)g_denied_kept < g_denied_dirs + g_denied_files)
            printf("  ... and %llu more\n",
                   (unsigned long long)(g_denied_dirs + g_denied_files - (uint64_t)g_denied_kept));
    }
    #undef HUM
}

// ---------------------------------------------------------------------------
// bun:ffi entry point — one-shot scan, returns a malloc'd JSON string.
// Caller must clonesize_free() it. Not reentrant (uses process globals).
// ---------------------------------------------------------------------------
// Reset every accumulating global — the dylib lives across calls under bun:ffi,
// so anything left over from the previous scan would be double-counted.
static void reset_state(void) {
    for (int i = 0; i < g_ngroups; i++) { free(g_group_names[i]); g_group_names[i] = NULL; }
    g_ngroups = 0;
    memset(g_group_naive, 0, sizeof g_group_naive);
    memset(g_group_files, 0, sizeof g_group_files);
    memset(g_group_private, 0, sizeof g_group_private);
    for (int i = 0; i < g_nnodes; i++) free(g_nodes[i].name);
    free(g_nodes); g_nodes = NULL; g_nnodes = 0; g_node_cap = 0;
    for (int i = 0; i < g_denied_kept; i++) { free(g_denied_paths[i]); g_denied_paths[i] = NULL; }
    g_denied_kept = 0; g_denied_dirs = 0; g_denied_files = 0; g_read_errors = 0;
    for (int i = 0; i < g_ncloud; i++) { free(g_cloud_roots[i]); g_cloud_roots[i] = NULL; }
    g_ncloud = 0;
    reset_cloud_buckets();
    g_qn = 0; g_pending = 0; g_done = 0;
}

/** The level of the next runs in this process (bun:ffi): 0 auto, 1 low, 2 balanced, 3 fast. */
__attribute__((visibility("default")))
void clonesize_set_performance(int mode) {
    g_perf = mode >= PERF_AUTO && mode <= PERF_FAST ? mode : PERF_AUTO;
}

__attribute__((visibility("default")))
char *clonesize_run_json(const char *path, int threads, int freeable,
                         unsigned long long min_bytes,
                         const char *const *excludes, int nexcludes,
                         int depth, int freeable_tree,
                         unsigned long long changed_since,
                         const char *cache_dir, int cache_read, int include_cloud) {
    g_nthreads = threads;
    g_freeable = freeable;
    g_min_blocks = (size_t)min_bytes;
    g_maxdepth = depth;                 // < 0 disables the tree
    g_freeable_tree = freeable_tree;
    g_mtime_min = changed_since;
    g_partner_mode = 0;
    g_cache_dir = (cache_dir && cache_dir[0]) ? cache_dir : NULL;
    g_cache_read = cache_read;
    g_skip_cloud = include_cloud ? 0 : 1;
    g_walk_cloud_roots = 0;
    if (g_freeable_tree && g_maxdepth < 0) g_maxdepth = 1;
    g_profile = getenv("PROFILE") ? 1 : 0;
    excludes_clear();
    for (int i = 0; i < nexcludes; i++) {
        if (excludes_add(excludes[i]) != 0) {
            fprintf(stderr, "clonesize: out of memory storing %d exclude paths\n", nexcludes);
            excludes_clear();
            return NULL;
        }
    }
    excludes_seal();

    reset_state();
    Result R;
    char *out = run_scan(path, &R) == 0 ? format_json(path, &R) : NULL;
    // The strings are the FFI caller's buffers, which die when this returns: a later
    // entry point (clonesize_bigfiles_json resets no excludes) must not read them.
    excludes_clear();
    return out;
}

// ---------------------------------------------------------------------------
// Volume reconcile: the authoritative used-bytes for a mount, straight from the
// APFS layer. ATTR_VOL_SPACEUSED is the same number `diskutil info <mount>`
// prints as "Volume Used Space" (verified byte-for-byte on this machine), so a
// scan that lands under it has a hole — unreadable subtrees, most likely.
// Attributes come back in sys/attr.h bit order: SIZE, SPACEFREE, SPACEAVAIL,
// then SPACEUSED (0x00800000, far later than the rest).
// ---------------------------------------------------------------------------
__attribute__((visibility("default")))
char *clonesize_volume_json(const char *mount) {
    struct attrlist al;
    memset(&al, 0, sizeof al);
    al.bitmapcount = ATTR_BIT_MAP_COUNT;
    al.commonattr  = ATTR_CMN_RETURNED_ATTRS;
    al.volattr     = ATTR_VOL_INFO | ATTR_VOL_SIZE | ATTR_VOL_SPACEFREE |
                     ATTR_VOL_SPACEAVAIL | ATTR_VOL_SPACEUSED;

    struct {
        uint32_t        length;
        attribute_set_t returned;
        off_t           size, spacefree, spaceavail, spaceused;
    } __attribute__((aligned(4), packed)) vb;
    memset(&vb, 0, sizeof vb);

    if (getattrlist(mount, &al, &vb, sizeof vb, FSOPT_PACK_INVAL_ATTRS) < 0) return NULL;

    char *out = malloc(1024);
    if (!out) return NULL;
    char *mesc = json_escape(mount);
    snprintf(out, 1024,
             "{\n  \"mount\": \"%s\",\n  \"size_bytes\": %llu,\n  \"used_bytes\": %llu,\n"
             "  \"free_bytes\": %llu,\n  \"available_bytes\": %llu\n}\n",
             mesc, (unsigned long long)vb.size, (unsigned long long)vb.spaceused,
             (unsigned long long)vb.spacefree, (unsigned long long)vb.spaceavail);
    free(mesc);
    return out;
}

// ---------------------------------------------------------------------------
// Clone-partner query: "the target shares N bytes with something — WHERE?"
//
// Phase 1 walks the TARGET and merges its shared-file extents into g_tgt_ranges.
// Phase 2 walks the wider ROOT and, for every shared file outside the target,
// measures how many of its bytes land inside those ranges. A file that overlaps
// is literally holding the same physical blocks, which is the only honest answer
// to "is this cache safe to delete".
// ---------------------------------------------------------------------------
static int cmp_partner_bytes(const void *a, const void *b) {
    const PartnerRec *x = a, *y = b;
    if (x->bytes > y->bytes) return -1;
    if (x->bytes < y->bytes) return 1;
    return strcmp(x->path, y->path);
}

static int cmp_partner_path(const void *a, const void *b) {
    const PartnerRec *x = a, *y = b;
    return strcmp(x->path, y->path);
}

/** Sorts + merges every collected extent into g_tgt_ranges. Drains g_outs. */
static void build_target_ranges(int nthreads) {
    size_t total = 0;
    for (int i = 0; i < nthreads; i++) total += g_outs[i].n;

    Ext *all = malloc((total ? total : 1) * sizeof(Ext));
    if (!all) { perror("malloc target exts"); exit(1); }
    size_t k = 0;
    for (int i = 0; i < nthreads; i++) {
        if (g_outs[i].n) memcpy(all + k, g_outs[i].exts, g_outs[i].n * sizeof(Ext));
        k += g_outs[i].n;
        free(g_outs[i].exts);
        free(g_outs[i].recs);
    }
    free(g_outs); g_outs = NULL;

    qsort(all, total, sizeof(Ext), cmp_ext);
    free(g_tgt_ranges);
    g_tgt_ranges = malloc((total ? total : 1) * sizeof(Range));
    if (!g_tgt_ranges) { perror("malloc target ranges"); exit(1); }
    g_ntgt_ranges = 0;
    size_t i = 0;
    while (i < total) {
        uint64_t cs = all[i].dev, ce = all[i].dev + all[i].len;
        size_t j = i + 1;
        while (j < total && all[j].dev < ce) {
            uint64_t en = all[j].dev + all[j].len;
            if (en > ce) ce = en;
            j++;
        }
        g_tgt_ranges[g_ntgt_ranges].start = cs;
        g_tgt_ranges[g_ntgt_ranges].end = ce;
        g_ntgt_ranges++;
        i = j;
    }
    free(all);
}

/** The partner query under the cloud policy already in g_skip_cloud (main() sets it from argv). */
static char *partners_run_json(const char *target, const char *root, int threads, int topn) {
    g_nthreads = threads;
    g_maxdepth = -1;
    g_freeable_tree = 0;
    g_min_blocks = 0;
    g_mtime_min = 0;
    excludes_clear();
    g_cache_dir = NULL;
    g_profile = getenv("PROFILE") ? 1 : 0;
    int nthreads = resolve_threads(0);
    if (topn <= 0) topn = 30;

    // Phase 1 — the target's own shared blocks.
    g_partner_mode = 0;
    g_partner_target = NULL;
    reset_state();
    spawn_walk(target, nthreads, -1);
    build_target_ranges(nthreads);

    uint64_t target_shared = 0;
    for (size_t r = 0; r < g_ntgt_ranges; r++) target_shared += g_tgt_ranges[r].end - g_tgt_ranges[r].start;

    // Phase 2 — who else holds them.
    g_partner_mode = 1;
    g_partner_target = target;
    g_partner_target_len = strlen(target);
    reset_state();
    spawn_walk(root, nthreads, -1);

    size_t np = 0;
    uint64_t opened = 0;
    for (int i = 0; i < nthreads; i++) { np += g_outs[i].npartners; opened += g_outs[i].files_opened; }
    PartnerRec *parts = malloc((np ? np : 1) * sizeof(PartnerRec));
    if (!parts) { perror("malloc partners"); exit(1); }
    size_t k = 0;
    for (int i = 0; i < nthreads; i++) {
        for (size_t j = 0; j < g_outs[i].npartners; j++) parts[k++] = g_outs[i].partners[j];
        free(g_outs[i].partners);
        free(g_outs[i].exts);
        free(g_outs[i].recs);
    }
    free(g_outs); g_outs = NULL;
    g_partner_mode = 0;
    g_partner_target = NULL;

    // Aggregate by parent directory before the top-N cut, so a cache split across
    // hundreds of files still shows up as one honest directory-level number.
    qsort(parts, np, sizeof(PartnerRec), cmp_partner_path);
    PartnerRec *dirs = malloc((np ? np : 1) * sizeof(PartnerRec));
    uint64_t *dir_files = malloc((np ? np : 1) * sizeof(uint64_t));
    if (!dirs || !dir_files) { perror("malloc partner dirs"); exit(1); }
    size_t ndirs = 0;
    for (size_t i = 0; i < np; i++) {
        const char *slash = strrchr(parts[i].path, '/');
        size_t dlen = slash ? (size_t)(slash - parts[i].path) : strlen(parts[i].path);
        if (ndirs > 0 && strlen(dirs[ndirs - 1].path) == dlen &&
            strncmp(dirs[ndirs - 1].path, parts[i].path, dlen) == 0) {
            dirs[ndirs - 1].bytes += parts[i].bytes;
            dir_files[ndirs - 1]++;
            continue;
        }
        char *d = malloc(dlen + 1);
        if (!d) { perror("malloc dir"); exit(1); }
        memcpy(d, parts[i].path, dlen); d[dlen] = '\0';
        dirs[ndirs].path = d;
        dirs[ndirs].bytes = parts[i].bytes;
        dir_files[ndirs] = 1;
        ndirs++;
    }

    qsort(parts, np, sizeof(PartnerRec), cmp_partner_bytes);
    // Insertion sort of the dir aggregates by bytes desc, carrying dir_files along
    // (a qsort would need the count packed into the record).
    for (size_t a = 1; a < ndirs; a++) {
        PartnerRec pv = dirs[a];
        uint64_t fv = dir_files[a];
        size_t b = a;
        while (b > 0 && dirs[b - 1].bytes < pv.bytes) {
            dirs[b] = dirs[b - 1];
            dir_files[b] = dir_files[b - 1];
            b--;
        }
        dirs[b] = pv;
        dir_files[b] = fv;
    }

    size_t cap = 8192 + (size_t)(np < (size_t)topn ? np : (size_t)topn) * 1024 +
                 (size_t)(ndirs < (size_t)topn ? ndirs : (size_t)topn) * 1024;
    char *out = malloc(cap);
    if (!out) { perror("malloc partners json"); exit(1); }
    size_t len = 0;
    #define PEMIT(...) do { \
        int need = snprintf(out + len, cap - len, __VA_ARGS__); \
        if (need < 0) break; \
        if ((size_t)need >= cap - len) { cap = (cap + need) * 2; out = realloc(out, cap); \
            need = snprintf(out + len, cap - len, __VA_ARGS__); } \
        len += need; \
    } while (0)

    uint64_t partner_total = 0;
    for (size_t i = 0; i < np; i++) partner_total += parts[i].bytes;

    char *tesc = json_escape(target), *resc = json_escape(root);
    PEMIT("{\n  \"target\": \"%s\",\n  \"root\": \"%s\",\n", tesc, resc);
    free(tesc); free(resc);
    PEMIT("  \"target_shared_bytes\": %llu,\n", (unsigned long long)target_shared);
    PEMIT("  \"partner_bytes\": %llu,\n", (unsigned long long)partner_total);
    PEMIT("  \"partner_files_total\": %llu,\n", (unsigned long long)np);
    PEMIT("  \"files_opened\": %llu,\n", (unsigned long long)opened);
    PEMIT("  \"denied_dirs\": %llu,\n", (unsigned long long)g_denied_dirs);
    PEMIT("  \"denied_files\": %llu,\n", (unsigned long long)g_denied_files);
    PEMIT("  \"partner_dirs\": [");
    for (size_t i = 0; i < ndirs && i < (size_t)topn; i++) {
        char *pesc = json_escape(dirs[i].path);
        PEMIT("%s\n    {\"path\": \"%s\", \"shared_bytes\": %llu, \"files\": %llu}",
              i ? "," : "", pesc, (unsigned long long)dirs[i].bytes, (unsigned long long)dir_files[i]);
        free(pesc);
    }
    PEMIT("%s],\n", ndirs ? "\n  " : "");
    PEMIT("  \"partner_files\": [");
    for (size_t i = 0; i < np && i < (size_t)topn; i++) {
        char *pesc = json_escape(parts[i].path);
        PEMIT("%s\n    {\"path\": \"%s\", \"shared_bytes\": %llu}",
              i ? "," : "", pesc, (unsigned long long)parts[i].bytes);
        free(pesc);
    }
    PEMIT("%s]\n}\n", np ? "\n  " : "");
    #undef PEMIT

    for (size_t i = 0; i < np; i++) free(parts[i].path);
    for (size_t i = 0; i < ndirs; i++) free(dirs[i].path);
    free(parts); free(dirs); free(dir_files);
    free(g_tgt_ranges); g_tgt_ranges = NULL; g_ntgt_ranges = 0;
    return out;
}

/**
 * The FFI entry: always stat-only for cloud-backed files. The policy lives in globals, so without this reset a
 * partner query inherited `include_cloud` from an earlier clonesize_run_json in the same process and opened them.
 */
__attribute__((visibility("default")))
char *clonesize_partners_json(const char *target, const char *root, int threads, int topn) {
    g_skip_cloud = 1;
    g_walk_cloud_roots = 0;
    return partners_run_json(target, root, threads, topn);
}

__attribute__((visibility("default")))
void clonesize_free(char *p) { free(p); }

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Big-file listing (--bigfiles): every regular file at or above a size floor,
// across many roots, from ONE parallel getattrlistbulk pass that never opens a
// file and never asks for PRIVATESIZE. Dedupe wants the ~0.1% of files that
// are large enough to matter, and PRIVATESIZE doubles the per-entry kernel
// cost (measured: 12 s vs 6 s system time over 379k files), so this pass has
// its own attribute list. Directories named in --prune-name are not entered.
// Progress goes to stderr as one JSON line per BIG_PROGRESS_EVERY files, so a
// caller reading the pipe can drive a spinner while the walk runs.
//
// --dir-state FILE (repeatable) takes the directory state an --index walk left behind (see "Directory state" below).
// A directory whose change time still equals the recorded one, and whose largest file was below the floor, holds no
// candidate: it costs one lstat() instead of a listing of every file in it. Every file this pass reports still comes
// from a listing made now, so a stale state can only leave a candidate out, never name a wrong one.
// ---------------------------------------------------------------------------
typedef struct { char *path; uint64_t dlen, alloc, fileid, mtime_ns, cloneid; uint32_t nlink, flags; int cloud; } BigRec;
// --dusize: a hard-linked inode seen by one thread; the names of one inode meet when the threads' lists are merged.
typedef struct { uint64_t fileid, alloc; } LinkRec;
typedef struct {
    BigRec *recs; size_t n, cap; uint64_t files, dirs, reused;
    // --dusize only: the allocated bytes of this thread's single-name files, and its hard-linked inodes.
    uint64_t alloc_sum; LinkRec *links; size_t nlinks, linkcap;
} BigOut;

#define BIG_PROGRESS_EVERY 200000ULL
#define MAX_PRUNE_NAMES 64
static struct attrlist g_big_al;
static uint64_t g_big_alopt;
static uint64_t g_big_min;
static const char *g_prune_names[MAX_PRUNE_NAMES];
static int g_nprune = 0;
static BigOut *g_big_outs = NULL;
static uint64_t g_big_progress = 0;   // files listed so far, all workers (atomic adds)
// --cloudfiles (`tools du downloaded`): list only cloud-backed files that are on
// disk (inside a File Provider domain, not dataless, allocated), so they can be evicted.
static int g_big_cloud_only = 0;
// --dusize (`tools du size`): sum what du counts and keep no record per file.
static int g_big_sum_only = 0;
// --dusize: the folders du would enter and this walk does not (a provider root, a dataless folder), so the caller
// knows the total is short and asks du instead.
static uint64_t g_big_cloud_pruned = 0;
// --dusize: the mounted volumes inside the root the walk does not cross, where du would.
static uint64_t g_big_mounts_skipped = 0;
static uint64_t g_big_dataless_skipped = 0;   // dataless files left out of a --bigfiles listing
// --ext / --keep-prefix / --compressed-only (`tools compress transparent`): bound the listing at discovery, so a
// broad root returns only the files a caller can use instead of every regular file for it to filter afterwards.
#define MAX_BIG_NAMES 64
static const char *g_big_exts[MAX_BIG_NAMES];   // listed extensions, case-insensitive; none = every extension
static int g_big_nexts = 0;
static const char *g_big_keep[MAX_BIG_NAMES];   // a name with one of these prefixes is listed whatever its size or type
static int g_big_nkeep = 0;
static int g_big_compressed_only = 0;           // list only UF_COMPRESSED files
static const char *g_big_states[MAX_BIG_NAMES];  // --dir-state files
static int g_big_nstates = 0;
static const char *g_big_state_note[MAX_BIG_NAMES];   // "used", or why the file could not serve
static int g_big_states_ready = 0;               // how many of them this walk can use

// The extension as `tools compress` reads it: after the last dot, or the whole name when there is none.
static int big_ext_ok(const char *name) {
    if (!g_big_nexts) return 1;
    const char *dot = strrchr(name, '.');
    const char *ext = dot ? dot + 1 : name;
    for (int i = 0; i < g_big_nexts; i++) {
        if (strcasecmp(ext, g_big_exts[i]) == 0) return 1;
    }
    return 0;
}

static int big_kept(const char *name) {
    for (int i = 0; i < g_big_nkeep; i++) {
        if (strncmp(name, g_big_keep[i], strlen(g_big_keep[i])) == 0) return 1;
    }
    return 0;
}

// Store one --ext or --keep-prefix value. A value past MAX_BIG_NAMES is refused (-1), never dropped.
static int push_big_name(const char **names, int *count, const char *flag, const char *value) {
    if (*count == MAX_BIG_NAMES) {
        fprintf(stderr, "clonesize: more than %d %s values\n", MAX_BIG_NAMES, flag);
        return -1;
    }
    names[(*count)++] = value;
    return 0;
}

static void big_setup_attrlist(void) {
    memset(&g_big_al, 0, sizeof g_big_al);
    g_big_al.bitmapcount = ATTR_BIT_MAP_COUNT;
    g_big_al.commonattr  = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE |
                           ATTR_CMN_MODTIME | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
    g_big_al.fileattr    = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE | ATTR_FILE_DATALENGTH;
    g_big_al.forkattr    = ATTR_CMNEXT_CLONEID;
    g_big_alopt = FSOPT_PACK_INVAL_ATTRS | FSOPT_ATTR_CMN_EXTENDED | FSOPT_NOFOLLOW;
}

static int is_pruned_name(const char *name) {
    for (int i = 0; i < g_nprune; i++) {
        if (strcmp(g_prune_names[i], name) == 0) return 1;
    }
    return 0;
}

static void big_push(BigOut *o, char *path, uint64_t dlen, uint64_t alloc, uint64_t fileid,
                     uint64_t mtime_ns, uint32_t nlink, int cloud, uint32_t flags, uint64_t cloneid) {
    if (o->n == o->cap) {
        o->cap = o->cap ? o->cap * 2 : 256;
        o->recs = realloc(o->recs, o->cap * sizeof(BigRec));
        if (!o->recs) { perror("realloc bigrecs"); exit(1); }
    }
    BigRec *r = &o->recs[o->n++];
    r->path = path; r->dlen = dlen; r->alloc = alloc; r->fileid = fileid; r->mtime_ns = mtime_ns; r->nlink = nlink;
    r->cloud = cloud; r->flags = flags; r->cloneid = cloneid;
}

// Entry layout without the fork attr (same order as process_dir's, minus
// privatesize at the tail):
//   0 u32 length | 4 returned_attrs(20) | 24 name attrref(8) | 32 objtype(4)
//   36 modtime timespec(16) | 52 flags u32(4) | 56 fileid u64(8) | 64 linkcount u32(4)
//   68 alloc off_t(8) | 76 datalength off_t(8)
// A dataless file is never listed by default: the dedupe caller reads every
// candidate, and reading a placeholder downloads it.
// `dirpath/name`, with no second slash when dirpath already ends in one (a root of "/" or "/x/").
static char *idx_child_path(const char *dirpath, const char *name);

static void big_load_states(const char *const *roots, int nroots);
static int big_reuse_dir(BigOut *o, const char *dirpath, int dircloud);
static void big_free_states(void);

/** Counts files the walk has seen and prints the progress line whenever the total passes a multiple of its step. */
static void big_note_files(BigOut *o, uint64_t n, const char *dirpath) {
    o->files += n;
    uint64_t seen = __atomic_add_fetch(&g_big_progress, n, __ATOMIC_RELAXED);
    // The progress line is the listing's alone: `tools du size` answers like `du -sk`, which prints none.
    if (g_big_sum_only || seen / BIG_PROGRESS_EVERY == (seen - n) / BIG_PROGRESS_EVERY) return;
    char *desc = json_escape(dirpath);
    fprintf(stderr, "{\"progress\":true,\"files\":%llu,\"dir\":\"%s\"}\n", (unsigned long long)seen, desc);
    free(desc);
}

/** Queues a subdirectory unless this walk stays out of it. Returns 1 for a dataless folder its parent has to count. */
static int big_enter(const char *dirpath, const char *name, uint32_t fflags, int dircloud) {
    if (g_nprune && is_pruned_name(name)) return 0;
    // A doubled slash would miss the foreign-mount list (`/x//Data` is not `/x/Data`) and cross it.
    char *sub = idx_child_path(dirpath, name);
    if (is_cloud_root(dirpath, name)) {
        if (g_big_cloud_only) note_cloud_root(sub);
        if (g_big_sum_only) __atomic_add_fetch(&g_big_cloud_pruned, 1, __ATOMIC_RELAXED);
        free(sub);
        return 0;
    }
    // Same pruning as the scan walk: without it --bigfiles descends
    // into every other volume mounted inside a root, so cross-volume
    // pairs join duplicate sets that clonefile can never share.
    if ((g_nexcludes || g_nforeign) && is_excluded(sub)) {
        if (g_big_sum_only) __atomic_add_fetch(&g_big_mounts_skipped, 1, __ATOMIC_RELAXED);
        free(sub);
        return 0;
    }
    int childcloud = dircloud, dataless = 0;
    if (!childcloud && is_domain_candidate(dirpath, name)) childcloud = domain_bucket_for(sub);
    if (g_skip_cloud && (fflags & SF_DATALESS)) {
        if (childcloud && childcloud != dircloud) cloud_add(childcloud, 0, 0, 1, 0, 0);
        else dataless = 1;
        if (g_big_sum_only) __atomic_add_fetch(&g_big_cloud_pruned, 1, __ATOMIC_RELAXED);
        free(sub);
        return dataless;
    }
    q_push(sub, -1, -1, 0, childcloud);
    return 0;
}

static void big_process_dir(BigOut *o, const char *dirpath, int dircloud) {
    if (g_big_states_ready && big_reuse_dir(o, dirpath, dircloud)) return;
    int dfd = open(dirpath, O_RDONLY | O_DIRECTORY | O_NONBLOCK);
    if (dfd < 0) {
        // A denial is a hole the report NAMES, so it stays its own counter.
        // Everything else (EMFILE, ENFILE, EIO, ENOENT, ENOTDIR) drops the
        // whole subtree with nothing said: without this the walk exits 0 and
        // the caller accepts a truncated candidate list as a complete one.
        if (is_denial(errno)) note_denied(dirpath, 1);
        else note_read_error("open", dirpath, errno);
        return;
    }
    o->dirs++;
    uint64_t c_files = 0, c_dataless = 0, c_ddirs = 0, c_local = 0, c_only = 0;
    char buf[64 * 1024];
    for (;;) {
        int n = getattrlistbulk(dfd, &g_big_al, buf, sizeof buf, g_big_alopt);
        if (n < 0) {
            if (is_denial(errno)) note_denied(dirpath, 1);
            else note_read_error("getattrlistbulk", dirpath, errno);
            break;
        }
        if (n == 0) break;
        char *p = buf;
        for (int e = 0; e < n; e++) {
            char *entry = p;
            uint32_t len; memcpy(&len, entry, 4);
            uint32_t off = 4 + 20;
            int32_t nameoff; memcpy(&nameoff, entry + off, 4);
            const char *name = entry + off + nameoff;
            off += 8;
            uint32_t objtype; memcpy(&objtype, entry + off, 4); off += 4;
            int64_t mtime, mnsec;
            memcpy(&mtime, entry + off, 8);
            memcpy(&mnsec, entry + off + 8, 8);
            off += 16;
            uint32_t fflags; memcpy(&fflags, entry + off, 4); off += 4;
            uint64_t fileid; memcpy(&fileid, entry + off, 8); off += 8;
            uint32_t nlink;  memcpy(&nlink,  entry + off, 4); off += 4;
            off_t alloc; memcpy(&alloc, entry + off, 8); off += 8;
            off_t dlen;  memcpy(&dlen,  entry + off, 8); off += 8;
            uint64_t cloneid; memcpy(&cloneid, entry + off, 8); off += 8;
            p += len;

            if (objtype == VDIR) {
                if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
                c_ddirs += (uint64_t)big_enter(dirpath, name, fflags, dircloud);
                continue;
            }
            if (objtype != VREG) continue;
            int dataless = (fflags & SF_DATALESS) != 0;
            int cloud = dircloud || dataless;
            if (cloud) {
                c_files++;
                c_local += (uint64_t)alloc;
                if (dataless) { c_dataless++; c_only += (uint64_t)dlen; }
            }

            big_note_files(o, 1, dirpath);
            if (g_big_sum_only) {
                // What du counts: the allocated blocks of every regular file, a hard-linked inode once (its names are
                // kept per thread and summed once at the end). A placeholder's blocks count as reported, as du does.
                if (alloc > 0) {
                    if (nlink > 1) {
                        if (o->nlinks == o->linkcap) {
                            o->linkcap = o->linkcap ? o->linkcap * 2 : 256;
                            o->links = realloc(o->links, o->linkcap * sizeof(LinkRec));
                            if (!o->links) { perror("realloc dusize links"); exit(1); }
                        }
                        o->links[o->nlinks].fileid = fileid;
                        o->links[o->nlinks].alloc = (uint64_t)alloc;
                        o->nlinks++;
                    } else {
                        o->alloc_sum += (uint64_t)alloc;
                    }
                }
                continue;
            }
            if (g_big_cloud_only) {
                // On disk and evictable: inside a domain, not a placeholder, blocks allocated.
                if (!dircloud || dataless || alloc <= 0 || (uint64_t)alloc < g_big_min) continue;
            } else {
                if (g_skip_cloud && dataless) {
                    __atomic_add_fetch(&g_big_dataless_skipped, 1, __ATOMIC_RELAXED);
                    continue;
                }
                if (!big_kept(name) &&
                    ((uint64_t)dlen < g_big_min || !big_ext_ok(name) ||
                     (g_big_compressed_only && !(fflags & UF_COMPRESSED)))) continue;
            }

            char *full = idx_child_path(dirpath, name);
            uint64_t mtime_ns = (uint64_t)mtime * 1000000000ULL + (uint64_t)mnsec;
            big_push(o, full, (uint64_t)dlen, (uint64_t)alloc, fileid, mtime_ns, nlink, dircloud, fflags, cloneid);
        }
    }
    close(dfd);
    if (c_files || c_ddirs) {
        int id = dircloud ? dircloud : cloud_bucket(dirpath, 0, NULL);
        cloud_add(id, c_files, c_dataless, c_ddirs, c_local, c_only);
    }
}

static void *big_worker(void *arg) {
    BigOut *o = arg;
    cloud_thread_guard();
    int low = 0;
    qos_class_t own = qos_class_self();
    DirJob job;
    while (take_job((int)(o - g_big_outs), &job)) {
        follow_level(&low, own);
        big_process_dir(o, job.path, job.cloud);
        free(job.path);
        finish_job();
    }
    return NULL;
}

static int cmp_bigrec_path(const void *a, const void *b) {
    return strcmp(((const BigRec *)a)->path, ((const BigRec *)b)->path);
}

static char *big_run_json(const char *const *roots, int nroots, int threads, unsigned long long min_bytes,
                          const char *const *prune_names, int nprune, int cloud_only) {
    g_big_cloud_only = cloud_only;
    g_big_dataless_skipped = 0;
    g_nthreads = threads;
    g_big_min = min_bytes;
    g_nprune = 0;
    if (nprune > MAX_PRUNE_NAMES) {
        fprintf(stderr, "clonesize: more than %d prune names (got %d)\n", MAX_PRUNE_NAMES, nprune);
        return NULL;
    }
    for (int i = 0; i < nprune; i++) g_prune_names[g_nprune++] = prune_names[i];
    g_profile = getenv("PROFILE") ? 1 : 0;
    int nthreads = resolve_threads(1);

    reset_state();
    big_setup_attrlist();
    reset_foreign_mounts();
    for (int i = 0; i < nroots; i++) add_foreign_mounts(roots[i]);
    g_big_progress = 0;
    double t0 = now_s();
    big_load_states(roots, nroots);
    g_big_outs = calloc(nthreads, sizeof(BigOut));
    if (!g_big_outs) { perror("calloc bigwalk"); exit(1); }
    for (int i = 0; i < nroots; i++) q_push(strdup(roots[i]), -1, -1, 0, root_domain_bucket(roots[i]));
    if (nroots == 0) g_done = 1;
    run_workers(nthreads, big_worker, (char *)g_big_outs, sizeof(BigOut));

    size_t total = 0;
    uint64_t files = 0, dirs = 0, reused = 0;
    for (int i = 0; i < nthreads; i++) {
        total += g_big_outs[i].n; files += g_big_outs[i].files; dirs += g_big_outs[i].dirs; reused += g_big_outs[i].reused;
    }
    big_free_states();
    BigRec *all = malloc((total ? total : 1) * sizeof(BigRec));
    if (!all) { perror("malloc bigall"); exit(1); }
    size_t k = 0;
    for (int i = 0; i < nthreads; i++) {
        for (size_t j = 0; j < g_big_outs[i].n; j++) all[k++] = g_big_outs[i].recs[j];
        free(g_big_outs[i].recs);
    }
    free(g_big_outs); g_big_outs = NULL;
    // Worker interleaving is nondeterministic; a sorted list keeps the output
    // stable for callers that diff or cache it.
    qsort(all, total, sizeof(BigRec), cmp_bigrec_path);
    double walk_s = now_s() - t0;
    if (g_profile) fprintf(stderr, "[bigfiles] walk %.2fs files=%llu dirs=%llu big=%zu threads=%d\n",
                           walk_s, (unsigned long long)files, (unsigned long long)dirs, total, nthreads);

    size_t cap = 4096 + total * 256;
    char *out = malloc(cap);
    if (!out) { perror("malloc bigjson"); exit(1); }
    size_t len = 0;
    #define BEMIT(...) do { \
        int need = snprintf(out + len, cap - len, __VA_ARGS__); \
        if (need < 0) return out; \
        if ((size_t)need >= cap - len) { cap = (cap + need) * 2; out = realloc(out, cap); \
            if (!out) { perror("realloc bigjson"); exit(1); } \
            need = snprintf(out + len, cap - len, __VA_ARGS__); } \
        len += need; \
    } while (0)
    BEMIT("{\"files_listed\":%llu,\"dirs\":%llu,\"roots\":%d,\"min_bytes\":%llu,\"threads\":%d,\"walk_ms\":%llu,",
          (unsigned long long)files, (unsigned long long)dirs, nroots, (unsigned long long)min_bytes, nthreads,
          (unsigned long long)(walk_s * 1000.0));
    BEMIT("\"denied_dirs\":%llu,\"read_errors\":%llu,\"dataless_skipped\":%llu,",
          (unsigned long long)g_denied_dirs, (unsigned long long)g_read_errors,
          (unsigned long long)g_big_dataless_skipped);
    if (g_big_nstates) {
        BEMIT("\"dirs_reused\":%llu,\"dir_states\":[", (unsigned long long)reused);
        for (int i = 0; i < g_big_nstates; i++) BEMIT("%s\"%s\"", i ? "," : "", g_big_state_note[i]);
        BEMIT("],");
    }
    if (cloud_only) {
        char *cj = cloud_json();
        BEMIT("\"cloud_backed\":%s,\"skipped_cloud\":[", cj);
        free(cj);
        for (int c = 0; c < g_ncloud; c++) {
            char *cesc = json_escape(g_cloud_roots[c]);
            BEMIT("%s\"%s\"", c ? "," : "", cesc);
            free(cesc);
        }
        BEMIT("],");
    }
    BEMIT("\"files\":[");
    for (size_t i = 0; i < total; i++) {
        char *pesc = json_escape(all[i].path);
        // mtime_ns is emitted as a string: it is past 2^53 and a JSON number would lose precision.
        BEMIT("%s{\"path\":\"%s\",\"size\":%llu,\"alloc\":%llu,\"fileid\":%llu,\"mtime_ns\":\"%llu\",\"nlink\":%u",
              i ? "," : "", pesc, (unsigned long long)all[i].dlen, (unsigned long long)all[i].alloc,
              (unsigned long long)all[i].fileid, (unsigned long long)all[i].mtime_ns, all[i].nlink);
        BEMIT(",\"flags\":%u,\"clone_id\":\"%llx\"", all[i].flags, (unsigned long long)all[i].cloneid);
        int cb = all[i].cloud;
        if (cb > 0 && cb <= MAX_CLOUD_BUCKETS && g_cb[cb].path) {
            char *desc = json_escape(g_cb[cb].path);
            char *vesc = json_escape(g_cb[cb].provider);
            BEMIT(",\"domain\":\"%s\",\"provider\":\"%s\"", desc, vesc);
            free(desc);
            free(vesc);
        }
        BEMIT("}");
        free(pesc);
        free(all[i].path);
    }
    BEMIT("]}\n");
    #undef BEMIT
    free(all);
    return out;
}

__attribute__((visibility("default")))
char *clonesize_bigfiles_json(const char *const *roots, int nroots, int threads,
                              unsigned long long min_bytes,
                              const char *const *prune_names, int nprune) {
    // Same stale-global hazard as the partner query: never inherit an earlier include_cloud scan.
    g_skip_cloud = 1;
    g_walk_cloud_roots = 0;
    return big_run_json(roots, nroots, threads, min_bytes, prune_names, nprune, 0);
}

/**
 * `tools du downloaded`: every cloud-backed file under `root` that is on disk
 * (inside a File Provider domain, not dataless, allocated >= min_bytes). A
 * listing only: no file is opened. include_cloud walks the skipped provider roots too,
 * with the dataless-folder pruning and the kernel materialize guard still on.
 */
__attribute__((visibility("default")))
char *clonesize_cloudfiles_json(const char *root, int threads, unsigned long long min_bytes, int include_cloud) {
    g_skip_cloud = 1;
    g_walk_cloud_roots = include_cloud ? 1 : 0;
    excludes_clear();
    const char *roots[1] = { root };
    return big_run_json(roots, 1, threads, min_bytes, NULL, 0, 1);
}

static int cmp_linkrec(const void *a, const void *b) {
    uint64_t x = ((const LinkRec *)a)->fileid, y = ((const LinkRec *)b)->fileid;
    return x < y ? -1 : x > y;
}

/**
 * `tools du size`: what `du -sk <root>` reports, from the listing walk alone. du sums the allocated blocks of every
 * regular file and counts a hard-linked inode once; so does this, from one parallel getattrlistbulk pass that never
 * opens a file and never asks for PRIVATESIZE. The dedupe scan's `naive_bytes` is the same figure, but that scan
 * opens every candidate for its extents (13.6 s cold against du's 5.5 s on a 5 GB worktree, 2026-10-30). A foreign
 * mount inside the root is not entered, where du would cross it; `skipped_mounts` counts them, and the caller then
 * asks du. A cloud-provider root (Library/CloudStorage,
 * Library/Mobile Documents) and a dataless folder are not entered either, since reading them can block in the
 * provider or download; `skipped_cloud` counts them, and the caller then asks du. `kib` rounds up, as du does.
 */
__attribute__((visibility("default")))
char *clonesize_dusize_json(const char *root, int threads) {
    g_skip_cloud = 1;
    g_walk_cloud_roots = 0;
    excludes_clear();
    g_big_cloud_only = 0;
    g_big_dataless_skipped = 0;
    g_big_sum_only = 1;
    g_big_cloud_pruned = 0;
    g_big_mounts_skipped = 0;
    g_nthreads = threads;
    g_big_min = 0;
    g_nprune = 0;
    g_profile = getenv("PROFILE") ? 1 : 0;
    int nthreads = resolve_threads(1);

    reset_state();
    big_setup_attrlist();
    reset_foreign_mounts();
    add_foreign_mounts(root);
    g_big_progress = 0;
    double t0 = now_s();
    g_big_outs = calloc(nthreads, sizeof(BigOut));
    if (!g_big_outs) { perror("calloc dusize"); exit(1); }
    q_push(strdup(root), -1, -1, 0, root_domain_bucket(root));
    run_workers(nthreads, big_worker, (char *)g_big_outs, sizeof(BigOut));

    uint64_t bytes = 0, files = 0, dirs = 0;
    size_t nlinks = 0;
    for (int i = 0; i < nthreads; i++) {
        bytes += g_big_outs[i].alloc_sum;
        files += g_big_outs[i].files;
        dirs += g_big_outs[i].dirs;
        nlinks += g_big_outs[i].nlinks;
    }
    LinkRec *links = malloc((nlinks ? nlinks : 1) * sizeof(LinkRec));
    if (!links) { perror("malloc dusize links"); exit(1); }
    size_t k = 0;
    for (int i = 0; i < nthreads; i++) {
        for (size_t j = 0; j < g_big_outs[i].nlinks; j++) links[k++] = g_big_outs[i].links[j];
        free(g_big_outs[i].links);
        free(g_big_outs[i].recs);
    }
    free(g_big_outs); g_big_outs = NULL;
    g_big_sum_only = 0;
    // One inode, many names: du counts it once.
    qsort(links, nlinks, sizeof(LinkRec), cmp_linkrec);
    uint64_t inodes = 0;
    for (size_t i = 0; i < nlinks; i++) {
        if (i == 0 || links[i].fileid != links[i - 1].fileid) { bytes += links[i].alloc; inodes++; }
    }
    free(links);
    double walk_s = now_s() - t0;
    if (g_profile) fprintf(stderr, "[dusize] walk %.2fs files=%llu dirs=%llu threads=%d\n", walk_s,
                           (unsigned long long)files, (unsigned long long)dirs, nthreads);

    char *out = malloc(512);
    if (!out) { perror("malloc dusize json"); exit(1); }
    snprintf(out, 512,
             "{\"kib\":%llu,\"bytes\":%llu,\"files\":%llu,\"dirs\":%llu,\"hardlinked_inodes\":%llu,\"threads\":%d,"
             "\"walk_ms\":%llu,\"denied_dirs\":%llu,\"read_errors\":%llu,\"skipped_cloud\":%llu,"
             "\"skipped_mounts\":%llu}\n",
             (unsigned long long)((bytes + 1023) / 1024), (unsigned long long)bytes, (unsigned long long)files,
             (unsigned long long)dirs, (unsigned long long)inodes, nthreads, (unsigned long long)(walk_s * 1000.0),
             (unsigned long long)g_denied_dirs, (unsigned long long)g_read_errors,
             (unsigned long long)g_big_cloud_pruned, (unsigned long long)g_big_mounts_skipped);
    return out;
}

// ---------------------------------------------------------------------------
// Directory-size index (--index), the walk behind `tools du index`.
//
// One parallel getattrlistbulk pass that never opens a file. Each directory has
// exactly one worker, so its direct files are summed in stack locals and written
// into its own node once, at the end of the listing: no lock and no per-file
// record, which is what lets memory grow with the DIRECTORY count instead of the
// file count (--depth keeps a 40-byte record per file). After the walk one
// descending-id pass rolls the totals up (a parent's id is always below its
// child's), and every directory whose subtree is under --min-dir-bytes is folded
// into its nearest stored ancestor. A flagged directory (denied, incomplete
// listing, skipped cloud root or mount) is always stored, with its ancestors, so
// the report can name it.
//
// Output is NDJSON on stdout, written after the roll-up, in ascending node id
// (parents before children):
//   {"t":"d",...}  one stored directory (the root has "p":-1 and its path as "n")
//   {"t":"r",...}  --region only: the region root's totals over what was walked
//   {"t":"b",...}  one file at or above --big-file-floor, owned by a stored node
//   {"t":"k",...}  --region only: a direct child named in --keep-file, not entered
//   {"t":"e",...}  the last line: counts, errors, timing
// Progress goes to stderr as {"progress":true,...} every 500 ms while walking.
//
// --region DIR --keep-file F re-walks one stored directory for `index update`.
// F holds "fileid<TAB>path" lines naming DIR's stored children; a child whose
// name and fileid both match is reported as kept and not entered, so the walk
// covers DIR's own files plus its folded (or new) subdirectories only.
// Error classes: EACCES/EPERM count as denied, ENOENT/ENOTDIR as vanished (a
// live tree changes under the walk), anything else as an error that flags the
// directory incomplete. The caller decides what an error means.
// ---------------------------------------------------------------------------
typedef struct {
    int      parent;            // node id, -1 for the root
    uint32_t flags;             // IDX_F_* bits
    char    *name;              // basename; the root holds its path
    uint64_t fileid;
    int64_t  dir_mtime_ms;
    uint64_t alloc, dlen, priv, files, dirs;   // direct files, then the subtree after the roll-up
    uint64_t compressed_files, compressed_logical, compressed_alloc;
    uint64_t max_file;          // largest datalength in the subtree
    int64_t  newest_mtime_s;    // newest file mtime in the subtree
    int64_t  ctime_ns;          // the directory's own change time, read before its listing (--state-out)
    uint8_t  stored;
    uint8_t  reusable;          // its listing may stand in for the next walk (see the state file)
} INode;

#define IDX_F_DENIED     1u
#define IDX_F_INCOMPLETE 2u
#define IDX_F_CLOUD      4u
#define IDX_F_MOUNT      8u
#define IDX_F_BLOCKED    32u   // given up by the stall watchdog (see idx_watchdog)
#define IDX_F_KEEP       (IDX_F_DENIED | IDX_F_INCOMPLETE | IDX_F_CLOUD | IDX_F_MOUNT | IDX_F_BLOCKED)

// Nodes live in fixed chunks that never move, so a worker may write its own
// node while another worker interns new ones (a realloc'd array would not allow
// that). A chunk pointer is published under g_imtx before any id inside it is
// handed out, and the id reaches a worker through the queue mutex.
#define IDX_CHUNK_BITS 16
#define IDX_CHUNK      (1 << IDX_CHUNK_BITS)
#define IDX_MAX_CHUNKS 16384
static INode *g_ichunks[IDX_MAX_CHUNKS];
static int g_inn = 0;
static pthread_mutex_t g_imtx = PTHREAD_MUTEX_INITIALIZER;

static inline INode *inode(int id) { return &g_ichunks[id >> IDX_CHUNK_BITS][id & (IDX_CHUNK - 1)]; }

typedef struct { char *path; int node; uint64_t dlen, alloc, fileid; int64_t mtime_ms; uint32_t nlink; } IdxBig;
// One per worker. `mtx` guards the hand-over between the worker and the stall
// watchdog: the worker touches shared state (the queue, nodes, its big-file list)
// only while holding it with state 1, and the watchdog may flip a stalled worker
// to state 2 (given up) while it sits outside the lock in open() or
// getattrlistbulk(). A given-up worker then touches nothing shared ever again.
typedef struct {
    IdxBig *big; size_t nbig, capbig, big_total; uint64_t dirs;
    pthread_mutex_t mtx;
    int state;              // 0 idle, 1 working on `path`, 2 given up by the watchdog
    double beat;            // now_s() of the worker's last progress
    const char *path;       // the directory being listed (owned by the worker)
    int node;
    thread_act_t thread;    // the worker's Mach thread, for its CPU time (set before its first job)
    uint64_t cpu_us;        // its CPU time at the watchdog's last look
} IdxOut;
typedef struct { char *name; uint64_t fileid; } IdxKeep;

static struct attrlist g_idx_al, g_idx_al_plain;   // with PRIVATESIZE when asked for, and always without
static uint64_t g_idx_alopt, g_idx_alopt_plain;
static int      g_idx_private = 1;
static uint64_t g_idx_min_dir = 1048576;
static uint64_t g_idx_big_floor = 8388608;
static uint64_t g_idx_big_limit = 50000;
static int      g_idx_region = 0;
static IdxKeep *g_idx_keep = NULL;
static size_t   g_idx_nkeep = 0;
static char   **g_idx_kept = NULL;      // names of kept children, filled by the region root's worker only
static size_t   g_idx_nkept = 0, g_idx_capkept = 0;
static uint64_t g_idx_files = 0, g_idx_dirs = 0, g_idx_bytes = 0;   // progress, atomic adds once per directory
static uint64_t g_idx_denied = 0, g_idx_vanished = 0;
static int      g_idx_root_errno = 0;
static char     g_idx_lastdir[1024];
static pthread_mutex_t g_idx_lastmtx = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_idx_progmtx = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_idx_progcv  = PTHREAD_COND_INITIALIZER;
static int      g_idx_walking = 0;

// Directory state (--state-in / --state-out), what makes a repeated walk cheap.
//
// A directory's change time moves when an entry is added, removed or renamed in it, and nothing sets it back. So a
// walk that finds the change time of the last listing takes that listing's sums and subdirectory names from the state
// file, and pays one lstat() instead of open + getattrlistbulk over every file.
//
// What the change time does NOT show is a file that grows in place. A directory is therefore listed every time when
//   - a file in it was written within IDX_HOT_S before its listing (a log that is being written now), or
//   - it holds a file of IDX_STATE_MAX_FILE or more (a database, a disk image, a finished log that is opened again).
// A small old file that starts to grow is missed until its directory changes or a walk without --state-in runs, which
// is why the caller makes a full walk once a week. Private sizes cost more than the rest of a listing together, so a
// directory that is only listed again for a growing file keeps its private sum and adds what its files grew, as long
// as every byte of it was private: bytes written in place are shared with nobody. A directory that held shared bytes
// reads its private sizes again, because a clone rewritten in place turns private without changing its size. A clone
// made or deleted elsewhere changes private sizes without touching this directory; that waits for the full walk (a
// relisted directory reads them when it already held shared bytes).
//
// The file is a header, fixed records in node order (a parent before its children) and the names. It is only valid for
// the same root, volume, excludes, private and cloud setting (`key`), and it is read on the Mac that wrote it.
#define IDX_STATE_MAGIC    0x3153444c44554754ull   // "TGUDLDS1"
#define IDX_STATE_MAX_FILE 1048576ull
#define IDX_HOT_S          86400
#define IDX_BLOCK          4096ull
typedef struct { uint64_t magic, key, fsid, nrec, names; int64_t written_s; } IdxStateHead;
typedef struct {
    uint64_t fileid;
    int64_t  ctime_ns;
    uint64_t dlen;
    uint32_t alloc_blk, priv_blk, files, max_file;
    int32_t  newest_s, parent;
    uint32_t name;             // offset into the names
    uint32_t flags;            // IDX_REC_* bits
} IdxStateRec;
#define IDX_REC_REUSABLE 1u    // stands in for the listing while the change time holds
#define IDX_REC_SUMS     2u    // the sums of a whole listing, and they fit their fields
/** A mapped state file and its lookup. `rec` stays NULL until the lookup stands, so a walk tests that one field. */
typedef struct {
    const IdxStateHead *head;
    size_t   bytes;
    const IdxStateRec *rec;
    const char *names;
    uint32_t *slot, mask;      // open addressing by fileid; a slot holds record + 1
    int32_t  *first, *next;    // each record's children
    dev_t    dev;              // --bigfiles only: the volume its inode numbers belong to
} DirState;
static const char *g_idx_state_in = NULL, *g_idx_state_out = NULL;
static DirState  g_ist;
static uint64_t  g_idx_reused = 0;
static const char *g_idx_state_note = "off";                  // what became of --state-in, for the last line

// Stall watchdog. macOS can hold an open() of another app's data (a container under
// ~/Library/Containers) until the user answers a privacy prompt; measured 2026-10-13:
// all 8 workers parked in open() at 0% CPU, and a $HOME walk that never ended. A
// worker whose directory makes no progress for g_idx_stall_s is given up: its folder
// is flagged blocked, the job counts as done, and a replacement worker carries on.
// The stuck thread ends with the process.
//
// One pending prompt gates every folder behind it (~/Library/Containers alone has
// over a thousand entries), so a thread per blocked folder would exhaust any pool.
// Two bounds keep the walk finite: the second given-up child of the same folder
// (never the walk root) gives up all that folder's other children at once, and at
// most g_idx_max_stuck threads may be stuck; at that cap, once no live worker is
// left, every queued folder is given up and the walk ends with them listed.
#define IDX_MAX_WORKERS 1024
static IdxOut   *g_idx_outs[IDX_MAX_WORKERS];
static pthread_t g_idx_th[IDX_MAX_WORKERS];
static int       g_idx_nworkers = 0;
static pthread_mutex_t g_idx_wmtx = PTHREAD_MUTEX_INITIALIZER;
static double    g_idx_stall_s = 10.0;   // --stall-seconds; 0 turns the watchdog off
static uint64_t  g_idx_blocked = 0;
static int       g_idx_max_stuck = 64;
static int       g_idx_stuck = 0;        // the watchdog's own count
#define IDX_MAX_GATES 4096
static int       g_idx_gate_parent[IDX_MAX_GATES], g_idx_gate_hits[IDX_MAX_GATES], g_idx_ngates = 0;
static int       g_idx_gated[IDX_MAX_GATES];   // folders whose children are given up on sight
static int       g_idx_ngated = 0;              // published with release, read with acquire
static pthread_mutex_t g_idx_gatemtx = PTHREAD_MUTEX_INITIALIZER;
// Test hooks: a directory (exact path, or any whose name starts with a prefix) whose
// open() "blocks" forever, as a privacy prompt does; and a lower stuck-thread cap.
static const char *g_idx_test_block = NULL;
static const char *g_idx_test_block_prefix = NULL;
static const char *g_idx_test_busy = NULL;   // CLONESIZE_TEST_BUSY_DIR: list this folder after 2.5 s of pure CPU
static const char *g_idx_test_eio = NULL;    // CLONESIZE_TEST_EIO_DIR: the listing of this folder fails with EIO

/** Flags a folder given up (watchdog or gate) and tells the caller on stderr. */
static void idx_report_blocked(int node, const char *path, double waited_s) {
    inode(node)->flags |= IDX_F_BLOCKED;
    __atomic_add_fetch(&g_idx_blocked, 1, __ATOMIC_RELAXED);
    char *pesc = json_escape(path);
    fprintf(stderr, "{\"blocked\":true,\"path\":\"%s\",\"waited_ms\":%llu}\n", pesc,
            (unsigned long long)(waited_s * 1000.0));
    fflush(stderr);
    free(pesc);
}

static int idx_is_gated(int node) {
    int n = __atomic_load_n(&g_idx_ngated, __ATOMIC_ACQUIRE);
    for (int i = 0; i < n; i++) if (g_idx_gated[i] == node) return 1;
    return 0;
}

static int idx_intern(int parent, const char *name, uint64_t fileid, int64_t mtime_ms, uint32_t flags) {
    char *nm = strdup(name);
    if (!nm) { perror("strdup index node"); exit(1); }
    pthread_mutex_lock(&g_imtx);
    int id = g_inn;
    int c = id >> IDX_CHUNK_BITS;
    if (c >= IDX_MAX_CHUNKS) { fprintf(stderr, "index: more than %d directories\n", IDX_MAX_CHUNKS * IDX_CHUNK); exit(1); }
    if (!g_ichunks[c]) {
        g_ichunks[c] = calloc(IDX_CHUNK, sizeof(INode));
        if (!g_ichunks[c]) { perror("calloc index chunk"); exit(1); }
    }
    g_inn++;
    pthread_mutex_unlock(&g_imtx);
    INode *n = inode(id);
    n->parent = parent;
    n->name = nm;
    n->fileid = fileid;
    n->dir_mtime_ms = mtime_ms;
    n->flags = flags;
    return id;
}

static int idx_in_list(const char *path, char *const *list, int n) {
    for (int i = 0; i < n; i++) if (strcmp(list[i], path) == 0) return 1;
    return 0;
}

static int cmp_keep_name(const void *a, const void *b) {
    return strcmp(((const IdxKeep *)a)->name, ((const IdxKeep *)b)->name);
}

/** 1 when `name` is a stored child of the region root with the same fileid. A
 *  different fileid means the directory was replaced, so it is walked again. */
static int idx_keep_match(const char *name, uint64_t fileid) {
    if (!g_idx_nkeep) return 0;
    IdxKeep key = { (char *)name, 0 };
    const IdxKeep *hit = bsearch(&key, g_idx_keep, g_idx_nkeep, sizeof(IdxKeep), cmp_keep_name);
    return hit && hit->fileid == fileid;
}

static void idx_note_kept(const char *name) {
    if (g_idx_nkept == g_idx_capkept) {
        g_idx_capkept = g_idx_capkept ? g_idx_capkept * 2 : 64;
        g_idx_kept = realloc(g_idx_kept, g_idx_capkept * sizeof(char *));
        if (!g_idx_kept) { perror("realloc kept"); exit(1); }
    }
    g_idx_kept[g_idx_nkept] = strdup(name);
    if (!g_idx_kept[g_idx_nkept]) { perror("strdup kept"); exit(1); }
    g_idx_nkept++;
}

/** Reads "fileid<TAB>path" lines. Only the basename matters: every line names a
 *  direct child of the region root. Returns -1 when the file cannot be read. */
static int idx_load_keep(const char *file) {
    FILE *f = fopen(file, "r");
    if (!f) return -1;
    size_t cap = 0;
    char *line = NULL;
    size_t lcap = 0;
    ssize_t len;
    while ((len = getline(&line, &lcap, f)) > 0) {
        while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
        char *tab = strchr(line, '\t');
        if (!tab) continue;
        *tab = '\0';
        const char *path = tab + 1;
        const char *slash = strrchr(path, '/');
        const char *base = slash ? slash + 1 : path;
        if (!*base) continue;
        if (g_idx_nkeep == cap) {
            cap = cap ? cap * 2 : 64;
            g_idx_keep = realloc(g_idx_keep, cap * sizeof(IdxKeep));
            if (!g_idx_keep) { perror("realloc keep"); exit(1); }
        }
        g_idx_keep[g_idx_nkeep].name = strdup(base);
        if (!g_idx_keep[g_idx_nkeep].name) { perror("strdup keep"); exit(1); }
        g_idx_keep[g_idx_nkeep].fileid = strtoull(line, NULL, 10);
        g_idx_nkeep++;
    }
    free(line);
    fclose(f);
    qsort(g_idx_keep, g_idx_nkeep, sizeof(IdxKeep), cmp_keep_name);
    return 0;
}

static void idx_setup_attrlist(void) {
    memset(&g_idx_al, 0, sizeof g_idx_al);
    g_idx_al.bitmapcount = ATTR_BIT_MAP_COUNT;
    g_idx_al.commonattr  = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE |
                           ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME | ATTR_CMN_FLAGS | ATTR_CMN_FILEID;
    g_idx_al.fileattr    = ATTR_FILE_LINKCOUNT | ATTR_FILE_ALLOCSIZE | ATTR_FILE_DATALENGTH;
    g_idx_alopt = FSOPT_PACK_INVAL_ATTRS | FSOPT_NOFOLLOW;
    g_idx_al_plain = g_idx_al;
    g_idx_alopt_plain = g_idx_alopt;
    if (g_idx_private) {
        // PRIVATESIZE doubles the kernel cost per entry (see --bigfiles), so it is opt-out.
        g_idx_al.forkattr = ATTR_CMNEXT_PRIVATESIZE;
        g_idx_alopt |= FSOPT_ATTR_CMN_EXTENDED;
    }
}

static void idx_open_failed(INode *me, int node, const char *dirpath, int err) {
    if (node == 0) g_idx_root_errno = err;
    if (err == EACCES || err == EPERM) {
        me->flags |= IDX_F_DENIED;
        __atomic_add_fetch(&g_idx_denied, 1, __ATOMIC_RELAXED);
    } else if (err == ENOENT || err == ENOTDIR) {
        __atomic_add_fetch(&g_idx_vanished, 1, __ATOMIC_RELAXED);
    } else {
        me->flags |= IDX_F_INCOMPLETE;
        note_read_error("open", dirpath, err);
    }
}

/** Takes the worker's lock and records progress. Returns 0, without the lock, when
 *  the watchdog has given this worker up: the caller must then touch nothing shared. */
static int idx_claim(IdxOut *t) {
    pthread_mutex_lock(&t->mtx);
    if (t->state == 2) { pthread_mutex_unlock(&t->mtx); return 0; }
    t->beat = now_s();
    return 1;
}

/** Canonical roots may already end in a separator (notably "/"). */
static char *idx_child_path(const char *dirpath, const char *name) {
    size_t pl = strlen(dirpath), nl = strlen(name);
    size_t sep = pl > 0 && dirpath[pl - 1] != '/';
    char *full = malloc(pl + sep + nl + 1);
    if (!full) { perror("malloc index path"); exit(1); }
    memcpy(full, dirpath, pl);
    if (sep) full[pl] = '/';
    memcpy(full + pl + sep, name, nl + 1);
    return full;
}

static int cmp_idxbig_alloc_desc(const void *a, const void *b);

/** Retain the best K entries in a heap with the worst retained entry at its root.
 *  Takes ownership of candidate.path, freeing discarded paths immediately. Used
 *  by each worker and again by the merge, so neither stage retains the corpus. */
static void idx_big_offer(IdxOut *t, IdxBig candidate) {
    if (!g_idx_big_limit || (t->nbig == g_idx_big_limit && cmp_idxbig_alloc_desc(&candidate, &t->big[0]) >= 0)) {
        free(candidate.path);
        return;
    }
    if (t->nbig < g_idx_big_limit) {
        if (t->nbig == t->capbig) {
            size_t cap = t->capbig ? t->capbig * 2 : 64;
            if (cap > g_idx_big_limit) cap = (size_t)g_idx_big_limit;
            t->big = realloc(t->big, cap * sizeof(IdxBig));
            if (!t->big) { perror("realloc index big"); exit(1); }
            t->capbig = cap;
        }
        size_t pos = t->nbig++;
        while (pos > 0) {
            size_t parent = (pos - 1) / 2;
            if (cmp_idxbig_alloc_desc(&candidate, &t->big[parent]) <= 0) break;
            t->big[pos] = t->big[parent];
            pos = parent;
        }
        t->big[pos] = candidate;
        return;
    }
    free(t->big[0].path);
    size_t pos = 0;
    while (pos * 2 + 1 < t->nbig) {
        size_t child = pos * 2 + 1;
        if (child + 1 < t->nbig && cmp_idxbig_alloc_desc(&t->big[child + 1], &t->big[child]) > 0) child++;
        if (cmp_idxbig_alloc_desc(&candidate, &t->big[child]) >= 0) break;
        t->big[pos] = t->big[child];
        pos = child;
    }
    t->big[pos] = candidate;
}

static uint64_t idx_mix(uint64_t x) { x ^= x >> 33; x *= 0xff51afd7ed558ccdull; x ^= x >> 33; return x; }

static uint64_t idx_fnv(uint64_t h, const char *s) {
    for (; *s; s++) { h ^= (uint8_t)*s; h *= 1099511628211ull; }
    return (h ^ 0xff) * 1099511628211ull;
}

/** What a state file must agree on with this walk: anything that changes which directories are seen or what is summed. */
static uint64_t idx_state_key(const char *root, int with_private, int with_excludes) {
    uint64_t h = idx_fnv(14695981039346656037ull, root);
    h = idx_fnv(h, with_private ? "private" : "plain");
    h = idx_fnv(h, g_skip_cloud ? "skip-cloud" : "cloud");
    for (int i = 0; with_excludes && i < g_nexcludes; i++) h = idx_fnv(h, g_excludes[i]);
    return h;
}

static void dirstate_free(DirState *ds) {
    if (ds->head) munmap((void *)ds->head, ds->bytes);
    free(ds->slot); free(ds->first); free(ds->next);
    memset(ds, 0, sizeof *ds);
}

/** Maps a state file and checks its shape. Returns NULL, or why it cannot serve. */
static const char *dirstate_map(const char *path, DirState *ds) {
    int fd = open(path, O_RDONLY);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) != 0) { if (fd >= 0) close(fd); return "missing"; }
    if ((uint64_t)st.st_size < sizeof(IdxStateHead)) { close(fd); return "damaged"; }
    const char *map = mmap(NULL, (size_t)st.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (map == MAP_FAILED) return "unreadable";
    const IdxStateHead *h = (const IdxStateHead *)map;
    ds->head = h;
    ds->bytes = (size_t)st.st_size;
    if (h->magic != IDX_STATE_MAGIC || h->nrec == 0 || h->nrec >= INT32_MAX || h->names == 0 || h->names > UINT32_MAX ||
        (uint64_t)st.st_size != sizeof(*h) + h->nrec * sizeof(IdxStateRec) + h->names) return "damaged";
    ds->names = (const char *)((const IdxStateRec *)(map + sizeof(*h)) + h->nrec);
    return ds->names[h->names - 1] == '\0' && ((const IdxStateRec *)(map + sizeof(*h)))->name < h->names ? NULL : "damaged";
}

/** Builds the lookup of a mapped state. Returns NULL, or why it cannot serve. */
static const char *dirstate_build(DirState *ds) {
    const IdxStateRec *rec = (const IdxStateRec *)(ds->head + 1);
    uint32_t n = (uint32_t)ds->head->nrec, slots = 1024;
    while (slots < n * 2u && slots < (1u << 31)) slots <<= 1;
    ds->slot = calloc(slots, sizeof(uint32_t));
    ds->first = malloc((size_t)n * sizeof(int32_t));
    ds->next = malloc((size_t)n * sizeof(int32_t));
    if (!ds->slot || !ds->first || !ds->next) return "no-memory";
    ds->mask = slots - 1;
    memset(ds->first, 0xff, (size_t)n * sizeof(int32_t));
    for (uint32_t i = 0; i < n; i++) {
        ds->next[i] = -1;
        // Only the first record is the root. Another one without a parent would be a subtree that no walk reaches.
        int parent_ok = i == 0 ? rec[i].parent == -1 : rec[i].parent >= 0 && rec[i].parent < (int32_t)i;
        if (rec[i].name >= ds->head->names || !parent_ok) return "damaged";
        if (rec[i].parent >= 0) { ds->next[i] = ds->first[rec[i].parent]; ds->first[rec[i].parent] = (int32_t)i; }
        uint32_t s = (uint32_t)idx_mix(rec[i].fileid) & ds->mask;
        while (ds->slot[s]) s = (s + 1) & ds->mask;
        ds->slot[s] = i + 1;
    }
    ds->rec = rec;
    return NULL;
}

/** The state's record of a directory that carries every bit of `flags`, or -1. */
static int32_t dirstate_rec(const DirState *ds, uint64_t fileid, uint32_t flags) {
    uint32_t s = (uint32_t)idx_mix(fileid) & ds->mask;
    while (ds->slot[s] && ds->rec[ds->slot[s] - 1].fileid != fileid) s = (s + 1) & ds->mask;
    return ds->slot[s] && (ds->rec[ds->slot[s] - 1].flags & flags) == flags ? (int32_t)(ds->slot[s] - 1) : -1;
}

/** Any mismatch leaves the walk full and says why in the last line. */
static void idx_load_state(const char *root, uint64_t fsid) {
    const char *why = dirstate_map(g_idx_state_in, &g_ist);
    if (!why && (g_ist.head->key != idx_state_key(root, g_idx_private, 1) || g_ist.head->fsid != fsid)) why = "other-options";
    if (!why) why = dirstate_build(&g_ist);
    if (why) dirstate_free(&g_ist);
    g_idx_state_note = why ? why : "used";
}

static DirState g_bst[MAX_BIG_NAMES];

/**
 * The --dir-state files a --bigfiles walk of these roots can use. A state written with --exclude lacks folders without
 * saying so, and one of another volume names other inodes, so both are refused; private sizes do not matter here.
 */
static void big_load_states(const char *const *roots, int nroots) {
    g_big_states_ready = 0;
    for (int i = 0; i < g_big_nstates; i++) {
        DirState *ds = &g_bst[g_big_states_ready];
        const char *why = dirstate_map(g_big_states[i], ds);
        if (!why) {
            const char *of = ds->names + ((const IdxStateRec *)(ds->head + 1))->name;
            if (ds->head->key != idx_state_key(of, 1, 0) && ds->head->key != idx_state_key(of, 0, 0)) why = "other-options";
        }
        if (!why) {
            why = "other-volume";
            for (int r = 0; r < nroots && why; r++) {
                struct stat st;
                struct statfs sfs;
                if (stat(roots[r], &st) != 0 || statfs(roots[r], &sfs) != 0) continue;
                if (ds->head->fsid != (((uint64_t)(uint32_t)sfs.f_fsid.val[0] << 32) | (uint32_t)sfs.f_fsid.val[1])) continue;
                ds->dev = st.st_dev;
                why = NULL;
            }
        }
        if (!why) why = dirstate_build(ds);
        if (why) dirstate_free(ds);
        else g_big_states_ready++;
        g_big_state_note[i] = why ? why : "used";
    }
}

static void big_free_states(void) {
    for (int i = 0; i < g_big_states_ready; i++) dirstate_free(&g_bst[i]);
    g_big_states_ready = 0;
}

/** Skips the listing of a directory that provably holds no file at the floor. Returns 0 to list it. */
static int big_reuse_dir(BigOut *o, const char *dirpath, int dircloud) {
    struct stat st;
    // A listing also counts what a cloud folder holds, so those are never skipped.
    if (dircloud || lstat(dirpath, &st) != 0 || !S_ISDIR(st.st_mode) || (st.st_flags & SF_DATALESS)) return 0;
    int64_t ctime_ns = (int64_t)st.st_ctimespec.tv_sec * 1000000000ll + st.st_ctimespec.tv_nsec;
    for (int i = 0; i < g_big_states_ready; i++) {
        const DirState *ds = &g_bst[i];
        int32_t r = st.st_dev == ds->dev ? dirstate_rec(ds, (uint64_t)st.st_ino, IDX_REC_REUSABLE) : -1;
        if (r < 0 || ds->rec[r].ctime_ns != ctime_ns || ds->rec[r].max_file >= g_big_min) continue;
        o->dirs++;
        o->reused++;
        if (ds->rec[r].files) big_note_files(o, ds->rec[r].files, dirpath);
        // Its record is reusable, so no subfolder of it was a mount, a cloud root or a placeholder.
        for (int32_t c = ds->first[r]; c >= 0; c = ds->next[c]) big_enter(dirpath, ds->names + ds->rec[c].name, 0, dircloud);
        return 1;
    }
    return 0;
}

/** Copies a record's sums into `me` and counts the directory. The caller holds the worker's lock. */
static void idx_take_rec(IdxOut *t, INode *me, const IdxStateRec *rec) {
    me->ctime_ns = rec->ctime_ns;
    me->alloc = rec->alloc_blk * IDX_BLOCK;
    me->priv = rec->priv_blk * IDX_BLOCK;
    me->dlen = rec->dlen;
    me->files = rec->files;
    me->max_file = rec->max_file;
    me->newest_mtime_s = rec->newest_s;
    me->reusable = 1;
    t->dirs++;
    __atomic_add_fetch(&g_idx_files, me->files, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_idx_dirs, 1, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_idx_bytes, me->alloc, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_idx_reused, 1, __ATOMIC_RELAXED);
}

/** A record cannot stand in for a listing when a file of it reaches this walk's big-file floor: the walk reports those. */
static int idx_holds_big(const IdxStateRec *rec) {
    return rec->files && rec->max_file >= g_idx_big_floor;
}

/** The same for a child seen in its parent's listing, when it has no subdirectories. The caller holds the worker's lock. */
static int idx_reuse_leaf(IdxOut *t, int node, int64_t ctime_ns) {
    INode *me = inode(node);
    int32_t r = dirstate_rec(&g_ist, me->fileid, IDX_REC_REUSABLE);
    if (r < 0 || g_ist.first[r] >= 0 || g_ist.rec[r].ctime_ns != ctime_ns || idx_holds_big(&g_ist.rec[r])) return 0;
    idx_take_rec(t, me, &g_ist.rec[r]);
    return 1;
}

/** Fills `node` from the state when its directory has not changed since it was listed. Returns 0 to list it. */
static int idx_reuse_dir(IdxOut *t, const char *dirpath, int node) {
    INode *me = inode(node);
    int32_t r = dirstate_rec(&g_ist, me->fileid, IDX_REC_REUSABLE);
    if (r < 0) return 0;
    const IdxStateRec *rec = &g_ist.rec[r];
    if (idx_holds_big(rec)) return 0;
    // One lstat() per subdirectory beats listing this one for their change times: 35 s against 51 s for 1.66 million
    // folders, because a listing pays for every file in it too (2026-12-29, benchmarks-du.md).
    struct stat st;
    if (lstat(dirpath, &st) != 0 || !S_ISDIR(st.st_mode) || (uint64_t)st.st_ino != rec->fileid || (st.st_flags & SF_DATALESS)) return 0;
    int64_t ctime_ns = (int64_t)st.st_ctimespec.tv_sec * 1000000000ll + st.st_ctimespec.tv_nsec;
    if (ctime_ns != rec->ctime_ns) return 0;
    if (!idx_claim(t)) return 0;   // given up meanwhile: the listing path sees it too and ends the worker
    me->dir_mtime_ms = (int64_t)st.st_mtimespec.tv_sec * 1000 + st.st_mtimespec.tv_nsec / 1000000;
    idx_take_rec(t, me, rec);
    for (int32_t c = g_ist.first[r]; c >= 0; c = g_ist.next[c]) {
        const char *name = g_ist.names + g_ist.rec[c].name;
        char *sub = idx_child_path(dirpath, name);
        uint32_t fl = g_nforeign && idx_in_list(sub, g_foreign_mounts, g_nforeign) ? IDX_F_MOUNT : 0;
        int child = idx_intern(node, name, g_ist.rec[c].fileid, 0, fl);
        if (fl) { free(sub); continue; }
        if (__atomic_load_n(&g_idx_ngated, __ATOMIC_ACQUIRE) && idx_is_gated(node)) { idx_report_blocked(child, sub, 0); free(sub); continue; }
        q_push(sub, -1, child, 0, 0);
    }
    t->state = 0;
    pthread_mutex_unlock(&t->mtx);
    return 1;
}

/** Writes every node's own sums (before the roll-up). Returns 0, and leaves no file, when it cannot be written. */
static int idx_save_state(const char *root, uint64_t fsid) {
    FILE *f = fopen(g_idx_state_out, "w");
    if (!f) { fprintf(stderr, "index state %s: %s\n", g_idx_state_out, strerror(errno)); return 0; }
    setvbuf(f, NULL, _IOFBF, 1 << 20);
    int nn = g_inn;
    IdxStateHead h = { IDX_STATE_MAGIC, idx_state_key(root, g_idx_private, 1), fsid, (uint64_t)nn, 0, (int64_t)time(NULL) };
    for (int id = 0; id < nn; id++) h.names += strlen(inode(id)->name) + 1;
    int ok = h.names <= UINT32_MAX && fwrite(&h, sizeof h, 1, f) == 1;
    uint32_t at = 0;
    for (int id = 0; ok && id < nn; id++) {
        const INode *n = inode(id);
        uint64_t ab = n->alloc / IDX_BLOCK, pb = n->priv / IDX_BLOCK;
        int fits = ab <= UINT32_MAX && pb <= UINT32_MAX && ab * IDX_BLOCK == n->alloc && pb * IDX_BLOCK == n->priv
            && n->files <= UINT32_MAX && n->max_file <= UINT32_MAX && n->newest_mtime_s <= INT32_MAX && n->newest_mtime_s >= INT32_MIN;
        IdxStateRec r = { n->fileid, n->ctime_ns, n->dlen, (uint32_t)ab, (uint32_t)pb, (uint32_t)n->files, (uint32_t)n->max_file,
                          (int32_t)n->newest_mtime_s, n->parent, at,
                          (n->reusable && fits ? IDX_REC_REUSABLE : 0) |
                          // A listing that stopped early summed part of the folder: its private sum is not one to carry on.
                          (fits && !(n->flags & IDX_F_KEEP) ? IDX_REC_SUMS : 0) };
        at += (uint32_t)strlen(n->name) + 1;
        ok = fwrite(&r, sizeof r, 1, f) == 1;
    }
    for (int id = 0; ok && id < nn; id++) ok = fwrite(inode(id)->name, strlen(inode(id)->name) + 1, 1, f) == 1;
    if (fclose(f) != 0) ok = 0;
    if (!ok) { fprintf(stderr, "index state %s: %s\n", g_idx_state_out, strerror(errno)); unlink(g_idx_state_out); }
    return ok;
}

// Entry layout: the --bigfiles layout, plus privatesize at offset 84 when private is on.
// A dataless folder is flagged as a skipped cloud folder (IDX_F_CLOUD) and not entered:
// entering it makes the File Provider fetch its listing. Files are never opened here.
// Returns 1 when the watchdog gave the directory up (the worker must then exit).
static int idx_process_dir(IdxOut *t, const char *dirpath, int node) {
    INode *me = inode(node);
    if (g_ist.rec && idx_reuse_dir(t, dirpath, node)) return 0;
    if (g_idx_test_block && strcmp(dirpath, g_idx_test_block) == 0) for (;;) sleep(3600);
    if (g_idx_test_busy && strcmp(dirpath, g_idx_test_busy) == 0) {
        // A slow listing that works the whole time (as PRIVATESIZE over big fragmented files does).
        volatile uint64_t spin = 0;
        double until = now_s() + 2.5;
        while (now_s() < until) spin++;
    }
    if (g_idx_test_block_prefix) {
        const char *base = strrchr(dirpath, '/');
        base = base ? base + 1 : dirpath;
        if (strncmp(base, g_idx_test_block_prefix, strlen(g_idx_test_block_prefix)) == 0) for (;;) sleep(3600);
    }
    int dfd = open(dirpath, O_RDONLY | O_DIRECTORY | O_NONBLOCK);
    int open_err = errno;
    if (!idx_claim(t)) { if (dfd >= 0) close(dfd); return 1; }
    if (dfd < 0) {
        idx_open_failed(me, node, dirpath, open_err);
        t->state = 0;
        pthread_mutex_unlock(&t->mtx);
        return 0;
    }
    pthread_mutex_unlock(&t->mtx);
    // Before the listing: a change during it then moves the change time past the one kept.
    struct stat dst;
    int keep_state = g_idx_state_out && fstat(dfd, &dst) == 0, skipped_child = 0;
    if (keep_state) {
        me->ctime_ns = (int64_t)dst.st_ctimespec.tv_sec * 1000000000ll + dst.st_ctimespec.tv_nsec;
        // A child named by the state file has no mtime from its parent's listing.
        me->dir_mtime_ms = (int64_t)dst.st_mtimespec.tv_sec * 1000 + dst.st_mtimespec.tv_nsec / 1000000;
    }
    int32_t same = keep_state && g_ist.rec ? dirstate_rec(&g_ist, me->fileid, IDX_REC_SUMS) : -1;
    if (same >= 0 && g_ist.rec[same].ctime_ns != me->ctime_ns) same = -1;
    // A folder that held shared bytes reads them again: a clone rewritten in place turns private at the same size.
    int with_priv = g_idx_private && (same < 0 || g_ist.rec[same].priv_blk < g_ist.rec[same].alloc_blk);
    uint64_t alloc_sum = 0, dlen_sum = 0, priv_sum = 0, files = 0, max_file = 0;
    uint64_t compressed_files = 0, compressed_logical = 0, compressed_alloc = 0;
    int64_t newest = 0;
    char buf[64 * 1024];
    for (;;) {
        int n = with_priv ? getattrlistbulk(dfd, &g_idx_al, buf, sizeof buf, g_idx_alopt)
                          : getattrlistbulk(dfd, &g_idx_al_plain, buf, sizeof buf, g_idx_alopt_plain);
        int list_err = errno;
        if (g_idx_test_eio && strcmp(dirpath, g_idx_test_eio) == 0) { n = -1; list_err = EIO; }
        if (!idx_claim(t)) { close(dfd); return 1; }
        if (n < 0) {
            if (is_denial(list_err)) { me->flags |= IDX_F_DENIED; __atomic_add_fetch(&g_idx_denied, 1, __ATOMIC_RELAXED); }
            else if (list_err == ENOENT || list_err == ENOTDIR) __atomic_add_fetch(&g_idx_vanished, 1, __ATOMIC_RELAXED);
            else { me->flags |= IDX_F_INCOMPLETE; note_read_error("getattrlistbulk", dirpath, list_err); }
            pthread_mutex_unlock(&t->mtx);
            break;
        }
        if (n == 0) { pthread_mutex_unlock(&t->mtx); break; }
        char *p = buf;
        for (int e = 0; e < n; e++) {
            char *entry = p;
            uint32_t len; memcpy(&len, entry, 4);
            uint32_t off = 4 + 20;
            int32_t nameoff; memcpy(&nameoff, entry + off, 4);
            const char *name = entry + off + nameoff;
            off += 8;
            uint32_t objtype; memcpy(&objtype, entry + off, 4); off += 4;
            int64_t mtime, mnsec;
            memcpy(&mtime, entry + off, 8);
            memcpy(&mnsec, entry + off + 8, 8);
            off += 16;
            int64_t csec, cnsec;
            memcpy(&csec, entry + off, 8);
            memcpy(&cnsec, entry + off + 8, 8);
            off += 16;
            uint32_t fflags; memcpy(&fflags, entry + off, 4); off += 4;
            uint64_t fileid; memcpy(&fileid, entry + off, 8); off += 8;
            uint32_t nlink;  memcpy(&nlink,  entry + off, 4); off += 4;
            off_t alloc; memcpy(&alloc, entry + off, 8); off += 8;
            off_t dlen;  memcpy(&dlen,  entry + off, 8); off += 8;
            off_t priv = 0;
            if (with_priv) { memcpy(&priv, entry + off, 8); off += 8; }
            p += len;

            if (objtype == VDIR) {
                if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;
                if (g_idx_region && node == 0 && idx_keep_match(name, fileid)) { idx_note_kept(name); continue; }
                char *sub = idx_child_path(dirpath, name);
                if (exclude_listed(sub)) { free(sub); continue; }
                uint32_t fl = 0;
                if (g_nforeign && idx_in_list(sub, g_foreign_mounts, g_nforeign)) fl = IDX_F_MOUNT;
                else if (is_cloud_root(dirpath, name)) { fl = IDX_F_CLOUD; note_cloud_root(sub); }
                else if (g_skip_cloud && (fflags & SF_DATALESS)) { fl = IDX_F_CLOUD; note_cloud_root(sub); }
                int64_t mms = mtime * 1000 + mnsec / 1000000;
                int child = idx_intern(node, name, fileid, mms, fl);
                if (fl) { skipped_child = 1; free(sub); continue; }   // a skipped root keeps its node (zero bytes, flagged)
                // A gated folder's children are given up without an open() that would block too.
                if (__atomic_load_n(&g_idx_ngated, __ATOMIC_ACQUIRE) && idx_is_gated(node)) {
                    idx_report_blocked(child, sub, 0);
                    free(sub);
                    continue;
                }
                // An unchanged folder without subfolders needs no call of its own: this listing carries its change time.
                if (g_ist.rec && idx_reuse_leaf(t, child, csec * 1000000000ll + cnsec)) { free(sub); continue; }
                q_push(sub, -1, child, 0, 0);
                continue;
            }
            if (objtype != VREG) continue;   // symlinks and others: not followed, not counted

            files++;
            alloc_sum += (uint64_t)alloc;
            dlen_sum += (uint64_t)dlen;
            if (fflags & UF_COMPRESSED) {
                compressed_files++;
                compressed_logical += (uint64_t)dlen;
                compressed_alloc += (uint64_t)alloc;
            }
            priv_sum += (uint64_t)priv;
            if ((uint64_t)dlen > max_file) max_file = (uint64_t)dlen;
            if (mtime > newest) newest = mtime;
            if ((uint64_t)dlen >= g_idx_big_floor) {
                t->big_total++;
                if (!g_idx_big_limit) continue;
                // A smaller allocation cannot enter a full heap; equal sizes still compare the path tie-breaker.
                if (t->nbig == g_idx_big_limit && (uint64_t)alloc < t->big[0].alloc) continue;
                IdxBig candidate = {
                    .path = idx_child_path(dirpath, name), .node = node, .dlen = (uint64_t)dlen,
                    .alloc = (uint64_t)alloc, .fileid = fileid, .mtime_ms = mtime * 1000 + mnsec / 1000000,
                    .nlink = nlink
                };
                idx_big_offer(t, candidate);
            }
        }
        pthread_mutex_unlock(&t->mtx);
    }
    close(dfd);
    if (!idx_claim(t)) return 1;
    me->alloc = alloc_sum;
    me->dlen = dlen_sum;
    me->compressed_files = compressed_files;
    me->compressed_logical = compressed_logical;
    me->compressed_alloc = compressed_alloc;
    if (g_idx_private && !with_priv) {
        int64_t grown = (int64_t)alloc_sum - (int64_t)(g_ist.rec[same].alloc_blk * IDX_BLOCK);
        int64_t kept = (int64_t)(g_ist.rec[same].priv_blk * IDX_BLOCK) + grown;
        priv_sum = kept > 0 ? (uint64_t)kept : 0;
    }
    me->priv = priv_sum;
    me->files = files;
    me->max_file = max_file;
    me->newest_mtime_s = newest;
    me->reusable = keep_state && !skipped_child && !compressed_files && !(me->flags & IDX_F_KEEP)
        && max_file < IDX_STATE_MAX_FILE && newest < (int64_t)time(NULL) - IDX_HOT_S;
    t->dirs++;
    __atomic_add_fetch(&g_idx_files, files, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_idx_dirs, 1, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_idx_bytes, alloc_sum, __ATOMIC_RELAXED);
    if ((t->dirs & 63) == 1) {
        pthread_mutex_lock(&g_idx_lastmtx);
        strncpy(g_idx_lastdir, dirpath, sizeof g_idx_lastdir - 1);
        g_idx_lastdir[sizeof g_idx_lastdir - 1] = '\0';
        pthread_mutex_unlock(&g_idx_lastmtx);
    }
    t->state = 0;
    pthread_mutex_unlock(&t->mtx);
    return 0;
}

static void *idx_worker(void *arg) {
    IdxOut *t = arg;
    cloud_thread_guard();
    int low = 0;
    follow_level(&low, qos_class_self());
    pthread_mutex_lock(&t->mtx);
    t->thread = pthread_mach_thread_np(pthread_self());
    pthread_mutex_unlock(&t->mtx);
    for (;;) {
        pthread_mutex_lock(&g_qmtx);
        while (g_qn == 0 && !g_done) pthread_cond_wait(&g_qcv, &g_qmtx);
        if (g_qn == 0 && g_done) { pthread_mutex_unlock(&g_qmtx); break; }
        DirJob job = g_q[--g_qn];
        pthread_mutex_unlock(&g_qmtx);

        pthread_mutex_lock(&t->mtx);
        t->state = 1;
        t->beat = now_s();
        t->path = job.path;
        t->node = job.node;
        pthread_mutex_unlock(&t->mtx);
        // Given up: the watchdog already counted this job as done. job.path stays
        // allocated, because the watchdog may still be reading it.
        if (idx_process_dir(t, job.path, job.node)) return NULL;
        free(job.path);

        pthread_mutex_lock(&g_qmtx);
        if (--g_pending == 0) { g_done = 1; pthread_cond_broadcast(&g_qcv); }
        pthread_mutex_unlock(&g_qmtx);
    }
    return NULL;
}

static void idx_spawn_worker(void) {
    pthread_mutex_lock(&g_idx_wmtx);
    if (g_idx_nworkers < IDX_MAX_WORKERS) {
        IdxOut *t = calloc(1, sizeof(IdxOut));
        if (!t) { perror("calloc index worker"); exit(1); }
        pthread_mutex_init(&t->mtx, NULL);
        g_idx_outs[g_idx_nworkers] = t;
        if (pthread_create(&g_idx_th[g_idx_nworkers], NULL, idx_worker, t) != 0) { perror("pthread_create"); exit(1); }
        g_idx_nworkers++;
    }
    pthread_mutex_unlock(&g_idx_wmtx);
}

/** Gives up queued folders: the children of `parent`, or every one when parent < 0. */
static void idx_drain_queue(int parent) {
    pthread_mutex_lock(&g_qmtx);
    size_t keep = 0, removed = 0;
    for (size_t i = 0; i < g_qn; i++) {
        DirJob job = g_q[i];
        if (parent < 0 || inode(job.node)->parent == parent) {
            idx_report_blocked(job.node, job.path, 0);
            free(job.path);
            removed++;
        } else {
            g_q[keep++] = job;
        }
    }
    g_qn = keep;
    g_pending -= removed;
    if (removed && g_pending == 0) { g_done = 1; pthread_cond_broadcast(&g_qcv); }
    pthread_mutex_unlock(&g_qmtx);
}

/** Counts a given-up child of `parent`; the second one gates the folder. Returns 1 then. */
static int idx_note_gate(int parent) {
    if (parent <= 0) return 0;   // never the walk root: one bad top-level folder must not cost the tree
    int gate = 0;
    pthread_mutex_lock(&g_idx_gatemtx);
    int i = 0;
    while (i < g_idx_ngates && g_idx_gate_parent[i] != parent) i++;
    if (i == g_idx_ngates && g_idx_ngates < IDX_MAX_GATES) { g_idx_gate_parent[i] = parent; g_idx_gate_hits[i] = 0; g_idx_ngates++; }
    if (i < g_idx_ngates && ++g_idx_gate_hits[i] == 2) {
        int n = g_idx_ngated;
        if (n < IDX_MAX_GATES) { g_idx_gated[n] = parent; __atomic_store_n(&g_idx_ngated, n + 1, __ATOMIC_RELEASE); gate = 1; }
    }
    pthread_mutex_unlock(&g_idx_gatemtx);
    return gate;
}

static int idx_live_workers(void) {
    pthread_mutex_lock(&g_idx_wmtx);
    int nw = g_idx_nworkers, live = 0;
    for (int i = 0; i < nw; i++) {
        pthread_mutex_lock(&g_idx_outs[i]->mtx);
        live += g_idx_outs[i]->state != 2;
        pthread_mutex_unlock(&g_idx_outs[i]->mtx);
    }
    pthread_mutex_unlock(&g_idx_wmtx);
    return live;
}

/** CPU time (user + system) a worker thread has used, in microseconds; 0 when it cannot be read. */
static uint64_t idx_thread_cpu_us(thread_act_t thread) {
    if (thread == MACH_PORT_NULL) return 0;
    thread_basic_info_data_t info;
    mach_msg_type_number_t count = THREAD_BASIC_INFO_COUNT;
    if (thread_info(thread, THREAD_BASIC_INFO, (thread_info_t)&info, &count) != KERN_SUCCESS) return 0;
    return (uint64_t)(info.user_time.seconds + info.system_time.seconds) * 1000000ull
         + (uint64_t)(info.user_time.microseconds + info.system_time.microseconds);
}

/** Gives up every worker whose directory has made no progress for g_idx_stall_s. All
 *  of one tick's give-ups are gated and drained before any replacement starts, so a
 *  replacement never picks up a sibling that is about to be given up anyway. */
static void idx_watchdog(void) {
    if (g_idx_stall_s <= 0) return;
    double now = now_s();
    pthread_mutex_lock(&g_idx_wmtx);
    int nw = g_idx_nworkers;
    pthread_mutex_unlock(&g_idx_wmtx);
    int given_up = 0;
    for (int i = 0; i < nw; i++) {
        IdxOut *t = g_idx_outs[i];
        char *path = NULL;
        int node = -1;
        double waited = 0;
        pthread_mutex_lock(&t->mtx);
        // A worker that keeps burning CPU is working, not parked: one getattrlistbulk call with
        // PRIVATESIZE over big, fragmented files (a log folder) took over 10 s at background I/O
        // priority on 2026-10-14 and was given up as "blocked", losing 3.9 GB. A privacy prompt
        // parks the thread in open() at 0% CPU, so CPU time that still grows resets the clock.
        uint64_t cpu = idx_thread_cpu_us(t->thread);
        int busy = cpu > 0 && cpu - t->cpu_us >= 20000;   // 20 ms of CPU since the last tick
        t->cpu_us = cpu;
        if (t->state == 1 && busy) t->beat = now;
        if (t->state == 1 && now - t->beat >= g_idx_stall_s) {
            t->state = 2;
            path = strdup(t->path);
            node = t->node;
            waited = now - t->beat;
        }
        pthread_mutex_unlock(&t->mtx);
        if (!path) continue;
        // The node's own worker can no longer write it.
        idx_report_blocked(node, path, waited);
        free(path);
        g_idx_stuck++;
        given_up++;
        if (idx_note_gate(inode(node)->parent)) idx_drain_queue(inode(node)->parent);
        pthread_mutex_lock(&g_qmtx);
        if (--g_pending == 0) { g_done = 1; pthread_cond_broadcast(&g_qcv); }
        pthread_mutex_unlock(&g_qmtx);
    }
    for (int i = 0; i < given_up; i++) {
        // A replacement only while the stuck count stays under the cap.
        if (g_idx_stuck - given_up + i + 1 >= g_idx_max_stuck) break;
        idx_spawn_worker();
    }
    // At the cap with nobody left to run the queue: give it up, so the walk ends.
    if (given_up && g_idx_stuck >= g_idx_max_stuck && idx_live_workers() == 0) idx_drain_queue(-1);
}

/** Prints progress every 500 ms until the walk ends; wakes at once when it does.
 *  Also runs the stall watchdog on the same tick. */
static void *idx_progress(void *arg) {
    (void)arg;
    double t0 = now_s();
    pthread_mutex_lock(&g_idx_progmtx);
    while (g_idx_walking) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_nsec += 500 * 1000 * 1000;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec += 1; ts.tv_nsec -= 1000000000L; }
        pthread_cond_timedwait(&g_idx_progcv, &g_idx_progmtx, &ts);
        if (!g_idx_walking) break;
        idx_watchdog();
        char dir[sizeof g_idx_lastdir];
        pthread_mutex_lock(&g_idx_lastmtx);
        memcpy(dir, g_idx_lastdir, sizeof dir);
        pthread_mutex_unlock(&g_idx_lastmtx);
        char *desc = json_escape(dir);
        fprintf(stderr, "{\"progress\":true,\"files\":%llu,\"dirs\":%llu,\"bytes\":%llu,\"elapsed_ms\":%llu,\"dir\":\"%s\"}\n",
                (unsigned long long)__atomic_load_n(&g_idx_files, __ATOMIC_RELAXED),
                (unsigned long long)__atomic_load_n(&g_idx_dirs, __ATOMIC_RELAXED),
                (unsigned long long)__atomic_load_n(&g_idx_bytes, __ATOMIC_RELAXED),
                (unsigned long long)((now_s() - t0) * 1000.0), desc);
        fflush(stderr);
        free(desc);
    }
    pthread_mutex_unlock(&g_idx_progmtx);
    return NULL;
}

static int cmp_idxbig_alloc_desc(const void *a, const void *b) {
    const IdxBig *x = a, *y = b;
    if (x->alloc != y->alloc) return x->alloc > y->alloc ? -1 : 1;
    return strcmp(x->path, y->path);
}

static int cmp_idxbig_path(const void *a, const void *b) {
    return strcmp(((const IdxBig *)a)->path, ((const IdxBig *)b)->path);
}

static void idx_emit_node(FILE *out, int id, const INode *n) {
    char *nm = json_escape(n->name);
    fprintf(out,
            "{\"t\":\"%s\",\"i\":%d,\"p\":%d,\"n\":\"%s\",\"f\":%llu,\"a\":%llu,\"l\":%llu,\"v\":%llu,\"c\":%llu,"
            "\"d\":%llu,\"x\":%llu,\"m\":%lld,\"dm\":%lld,\"fl\":%u,\"cf\":%llu,\"cl\":%llu,\"ca\":%llu}\n",
            (g_idx_region && id == 0) ? "r" : "d", id, n->parent, nm,
            (unsigned long long)n->fileid, (unsigned long long)n->alloc, (unsigned long long)n->dlen,
            (unsigned long long)n->priv, (unsigned long long)n->files, (unsigned long long)n->dirs,
            (unsigned long long)n->max_file, (long long)n->newest_mtime_s, (long long)n->dir_mtime_ms, n->flags,
            (unsigned long long)n->compressed_files, (unsigned long long)n->compressed_logical,
            (unsigned long long)n->compressed_alloc);
    free(nm);
}

/** Runs the --index walk over `root` and prints the NDJSON rows. Returns the exit code. */
static int run_index(const char *root, int nthreads) {
    double t0 = now_s();
    struct stat st;
    int lst = lstat(root, &st);
    if (lst != 0 || !S_ISDIR(st.st_mode)) {
        int err = lst != 0 ? errno : ENOTDIR;
        printf("{\"t\":\"e\",\"files\":0,\"dirs\":0,\"stored\":0,\"folded\":0,\"big\":0,\"big_total\":0,"
               "\"denied\":0,\"vanished\":0,\"errors\":0,\"blocked\":0,\"walk_ms\":0,\"threads\":%d,\"workers\":0,\"private\":%d,"
               "\"root_errno\":%d,\"fsid\":\"\"}\n", nthreads, g_idx_private, err);
        return 3;
    }

    // The volume id, so `index update` can refuse a database built on another volume.
    struct statfs sfs;
    uint64_t fsid = 0;
    if (statfs(root, &sfs) == 0) fsid = ((uint64_t)(uint32_t)sfs.f_fsid.val[0] << 32) | (uint32_t)sfs.f_fsid.val[1];

    reset_state();
    idx_setup_attrlist();
    collect_foreign_mounts(root);
    int64_t root_mtime_ms = (int64_t)st.st_mtimespec.tv_sec * 1000 + st.st_mtimespec.tv_nsec / 1000000;
    int rootnode = idx_intern(-1, root, (uint64_t)st.st_ino, root_mtime_ms, 0);
    // A region walk passes over the kept subfolders without recording them, and its state key would read as the
    // whole tree's: it neither takes nor writes one.
    if (g_idx_region) {
        if (g_idx_state_in) g_idx_state_note = "region";
        g_idx_state_in = g_idx_state_out = NULL;
    }
    if (g_idx_state_in) idx_load_state(root, fsid);

    g_idx_walking = 1;
    pthread_t prog;
    pthread_create(&prog, NULL, idx_progress, NULL);
    q_push(strdup(root), -1, rootnode, 0, 0);
    for (int i = 0; i < nthreads; i++) idx_spawn_worker();
    // Done means every job finished or was given up. A given-up worker never returns,
    // so only the others are joined.
    pthread_mutex_lock(&g_qmtx);
    while (!g_done) pthread_cond_wait(&g_qcv, &g_qmtx);
    pthread_mutex_unlock(&g_qmtx);
    pthread_mutex_lock(&g_idx_wmtx);
    int nw = g_idx_nworkers;
    pthread_mutex_unlock(&g_idx_wmtx);
    for (int i = 0; i < nw; i++) {
        pthread_mutex_lock(&g_idx_outs[i]->mtx);
        int given_up = g_idx_outs[i]->state == 2;
        pthread_mutex_unlock(&g_idx_outs[i]->mtx);
        if (!given_up) pthread_join(g_idx_th[i], NULL);
    }
    pthread_mutex_lock(&g_idx_progmtx);
    g_idx_walking = 0;
    pthread_cond_broadcast(&g_idx_progcv);
    pthread_mutex_unlock(&g_idx_progmtx);
    pthread_join(prog, NULL);
    double walk_s = now_s() - t0;
    int state_saved = g_idx_state_out ? idx_save_state(root, fsid) : 0;

    // Roll-up: children carry higher ids than their parent, so a descending pass
    // finishes every subtree before adding it to its parent.
    int nn = g_inn;
    for (int id = nn - 1; id > 0; id--) {
        INode *c = inode(id), *pa = inode(c->parent);
        pa->alloc += c->alloc;
        pa->dlen += c->dlen;
        pa->compressed_files += c->compressed_files;
        pa->compressed_logical += c->compressed_logical;
        pa->compressed_alloc += c->compressed_alloc;
        pa->priv += c->priv;
        pa->files += c->files;
        pa->dirs += c->dirs + 1;
        if (c->max_file > pa->max_file) pa->max_file = c->max_file;
        if (c->newest_mtime_s > pa->newest_mtime_s) pa->newest_mtime_s = c->newest_mtime_s;
    }
    // Fold: a subtree never exceeds its parent's, so the stored set is the
    // connected top of the tree; flagged nodes pull their ancestors in too.
    uint64_t stored = 0;
    for (int id = nn - 1; id >= 0; id--) {
        INode *n = inode(id);
        if (id == 0 || n->alloc >= g_idx_min_dir || (n->flags & IDX_F_KEEP)) n->stored = 1;
        if (n->stored && id > 0) inode(n->parent)->stored = 1;
    }
    for (int id = 0; id < nn; id++) stored += inode(id)->stored;

    // Given-up workers cannot touch shared state again. Merge their bounded heaps,
    // transferring path ownership instead of making a second corpus-sized array.
    size_t nbig = 0;
    IdxOut merged = {0};
    for (int i = 0; i < nw; i++) {
        IdxOut *worker = g_idx_outs[i];
        nbig += worker->big_total;
        for (size_t j = 0; j < worker->nbig; j++) idx_big_offer(&merged, worker->big[j]);
        free(worker->big);
        worker->big = NULL;
    }
    IdxBig *big = merged.big;
    size_t emit_big = merged.nbig;
    if (emit_big > 1) qsort(big, emit_big, sizeof(IdxBig), cmp_idxbig_path);

    static char obuf[1 << 20];
    setvbuf(stdout, obuf, _IOFBF, sizeof obuf);
    for (int id = 0; id < nn; id++) {
        INode *n = inode(id);
        if (n->stored) idx_emit_node(stdout, id, n);
    }
    for (size_t i = 0; i < emit_big; i++) {
        int owner = big[i].node;
        while (!inode(owner)->stored) owner = inode(owner)->parent;
        char *pesc = json_escape(big[i].path);
        printf("{\"t\":\"b\",\"o\":%d,\"p\":\"%s\",\"l\":%llu,\"a\":%llu,\"f\":%llu,\"m\":%lld,\"n\":%u}\n",
               owner, pesc, (unsigned long long)big[i].dlen, (unsigned long long)big[i].alloc,
               (unsigned long long)big[i].fileid, (long long)big[i].mtime_ms, big[i].nlink);
        free(pesc);
        free(big[i].path);
    }
    free(big);
    for (size_t i = 0; i < g_idx_nkept; i++) {
        char *nesc = json_escape(g_idx_kept[i]);
        printf("{\"t\":\"k\",\"n\":\"%s\"}\n", nesc);
        free(nesc);
    }
    INode *r = inode(0);
    printf("{\"t\":\"e\",\"files\":%llu,\"dirs\":%llu,\"stored\":%llu,\"folded\":%llu,\"big\":%zu,\"big_total\":%zu,"
           "\"denied\":%llu,\"vanished\":%llu,\"errors\":%llu,\"blocked\":%llu,\"walk_ms\":%llu,\"threads\":%d,"
           "\"workers\":%d,\"private\":%d,\"root_errno\":%d,\"fsid\":\"%016llx\",\"reused\":%llu,\"state\":\"%s\",\"state_saved\":%d}\n",
           (unsigned long long)r->files, (unsigned long long)r->dirs, (unsigned long long)stored,
           (unsigned long long)((uint64_t)nn - stored), emit_big, nbig,
           (unsigned long long)g_idx_denied, (unsigned long long)g_idx_vanished, (unsigned long long)g_read_errors,
           (unsigned long long)g_idx_blocked, (unsigned long long)(walk_s * 1000.0), nthreads, nw, g_idx_private,
           g_idx_root_errno,
           (unsigned long long)fsid, (unsigned long long)g_idx_reused, g_idx_state_note, state_saved);
    fflush(stdout);
    if (g_profile) fprintf(stderr, "[index] walk %.2fs nodes=%d stored=%llu big=%zu threads=%d\n",
                           walk_s, nn, (unsigned long long)stored, nbig, nthreads);
    return 0;
}

static void usage(const char *me) {
    fprintf(stderr,
        "usage: %s [options] <dir>\n"
        "  --format json        machine-readable JSON output\n"
        "  --threads N          worker threads, fixed (default: what --performance decides)\n"
        "  --performance MODE   auto (default: follows the load), low, balanced or fast\n"
        "  --freeable           also report Σ per-file ATTR_CMNEXT_PRIVATESIZE\n"
        "  --min-bytes N        skip files whose allocated size < N bytes\n"
        "  --changed-since EPOCH  only account files with mtime >= EPOCH seconds\n"
        "  --exclude PATH       prune this directory subtree (repeatable)\n"
        "  --partners-of PATH   list files sharing blocks with PATH (dir = scan root)\n"
        "  --top N              partner rows to print (default 30)\n"
        "  --volume             print the volume's authoritative used/free bytes\n"
        "  --bigfiles           list every regular file >= --min-bytes under ALL given dirs (JSON)\n"
        "  --prune-name NAME    with --bigfiles: never enter a directory with this name (repeatable)\n"
        "  --ext EXT            with --bigfiles: list only files with this extension (repeatable, any case)\n"
        "  --keep-prefix P      with --bigfiles: list a file whose name starts with P whatever its size or extension\n"
        "  --compressed-only    with --bigfiles: list only UF_COMPRESSED (decmpfs) files\n"
        "  --dir-state FILE     with --bigfiles: skip a folder this --index state proves unchanged and below --min-bytes (repeatable)\n"
        "  --cache-dir DIR      extent-cache directory (omit to disable the cache)\n"
        "  --no-cache           ignore the cache when reading (still writes it)\n"
        "  --include-cloud      walk ~/Library/CloudStorage and iCloud Drive, and open cloud-backed files\n"
        "                       (default: dataless files and File Provider domains are measured by stat only)\n"
        "  --cloudfiles         list cloud-backed files that are on disk (evictable) under the dir (JSON)\n"
        "  --dusize             what du -sk prints for the dir, from the listing walk (JSON, `tools du size`)\n"
        "  --index              per-directory NDJSON rows for `tools du index` (one dir)\n"
        "  --min-dir-bytes N    with --index: fold directories whose subtree is < N (default 1 MiB)\n"
        "  --big-file-floor N   with --index: report files with datalength >= N (default 8 MiB)\n"
        "  --big-file-limit N   with --index: keep at most N big files, largest first (default 50000)\n"
        "  --no-private         with --index: skip ATTR_CMNEXT_PRIVATESIZE (half the kernel cost)\n"
        "  --region             with --index: the dir is one stored region (index update)\n"
        "  --state-in F         with --index: take unchanged directories from this state file\n"
        "  --state-out F        with --index: write the state file for the next walk\n"
        "  --keep-file F        with --region: \"fileid<TAB>path\" lines of children not to enter\n"
        "  --stall-seconds S    with --index: give up a folder with no progress for S s (default 10, 0 = never)\n"
        "  --quiet              omit the per-group table\n"
        "  (env PROFILE=1       print phase timings to stderr)\n", me);
}

int main(int argc, char **argv) {
    const char *target = NULL, *partners_of = NULL;
    int json = 0, quiet = 0, volume = 0, topn = 30, bigfiles = 0, cloudfiles = 0;
    int index_mode = 0, dusize = 0;
    const char *keep_file = NULL;
    // Grown on demand: a fixed 4096 cap dropped every root past it with no
    // diagnostic, so a large fleet got a silently incomplete listing.
    const char **roots = NULL;
    int nroots = 0, roots_cap = 0;
    const char *prune[MAX_PRUNE_NAMES];
    int nprune = 0;
    atexit(excludes_clear);
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        if      (!strcmp(a, "--format") && i + 1 < argc) json = !strcmp(argv[++i], "json");
        else if (!strcmp(a, "--json"))                   json = 1;
        else if (!strcmp(a, "--threads") && i + 1 < argc) g_nthreads = atoi(argv[++i]);
        else if (!strcmp(a, "--performance") && i + 1 < argc) {
            if ((g_perf = parse_performance(argv[++i])) < 0) { fprintf(stderr, "clonesize: --performance takes auto, low, balanced or fast\n"); free(roots); return 2; }
        }
        else if (!strcmp(a, "--freeable"))               g_freeable = 1;
        else if (!strcmp(a, "--depth") && i + 1 < argc)  g_maxdepth = atoi(argv[++i]);
        else if (!strcmp(a, "--freeable-tree"))          { g_freeable_tree = 1; if (g_maxdepth < 0) g_maxdepth = 1; }
        else if (!strcmp(a, "--min-bytes") && i + 1 < argc) g_min_blocks = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--changed-since") && i + 1 < argc) g_mtime_min = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--exclude") && i + 1 < argc) {
            if (excludes_add(argv[++i]) != 0) { fprintf(stderr, "clonesize: out of memory storing --exclude paths\n"); free(roots); return 1; }
        }
        else if (!strcmp(a, "--partners-of") && i + 1 < argc) partners_of = argv[++i];
        else if (!strcmp(a, "--top") && i + 1 < argc)    topn = atoi(argv[++i]);
        else if (!strcmp(a, "--volume"))                 volume = 1;
        else if (!strcmp(a, "--bigfiles"))               bigfiles = 1;
        else if (!strcmp(a, "--cloudfiles"))             cloudfiles = 1;
        else if (!strcmp(a, "--index"))                  index_mode = 1;
        else if (!strcmp(a, "--dusize"))                 dusize = 1;
        else if (!strcmp(a, "--region"))                 g_idx_region = 1;
        else if (!strcmp(a, "--keep-file") && i + 1 < argc) keep_file = argv[++i];
        else if (!strcmp(a, "--state-in") && i + 1 < argc)  g_idx_state_in = argv[++i];
        else if (!strcmp(a, "--state-out") && i + 1 < argc) g_idx_state_out = argv[++i];
        else if (!strcmp(a, "--min-dir-bytes") && i + 1 < argc) g_idx_min_dir = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--big-file-floor") && i + 1 < argc) g_idx_big_floor = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--big-file-limit") && i + 1 < argc) g_idx_big_limit = strtoull(argv[++i], NULL, 10);
        else if (!strcmp(a, "--no-private"))             g_idx_private = 0;
        else if (!strcmp(a, "--stall-seconds") && i + 1 < argc) g_idx_stall_s = atof(argv[++i]);
        else if (!strcmp(a, "--compressed-only"))       g_big_compressed_only = 1;
        else if (!strcmp(a, "--dir-state") && i + 1 < argc) {
            if (push_big_name(g_big_states, &g_big_nstates, a, argv[++i]) != 0) { free(roots); return 2; }
        }
        else if (!strcmp(a, "--ext") && i + 1 < argc) {
            if (push_big_name(g_big_exts, &g_big_nexts, a, argv[++i]) != 0) { free(roots); return 2; }
        }
        else if (!strcmp(a, "--keep-prefix") && i + 1 < argc) {
            if (push_big_name(g_big_keep, &g_big_nkeep, a, argv[++i]) != 0) { free(roots); return 2; }
        }
        else if (!strcmp(a, "--prune-name") && i + 1 < argc) {
            // Refused, never dropped: an unread name is a folder the listing silently enters.
            if (nprune == MAX_PRUNE_NAMES) { fprintf(stderr, "clonesize: more than %d --prune-name names\n", MAX_PRUNE_NAMES); free(roots); return 2; }
            prune[nprune++] = argv[++i];
        }
        else if (!strcmp(a, "--cache-dir") && i + 1 < argc) g_cache_dir = argv[++i];
        else if (!strcmp(a, "--no-cache"))               g_cache_read = 0;
        else if (!strcmp(a, "--include-cloud"))          g_skip_cloud = 0;
        else if (!strcmp(a, "--quiet"))                  quiet = 1;
        else if (!strcmp(a, "-h") || !strcmp(a, "--help")) { usage(argv[0]); return 0; }
        else if (a[0] == '-') { fprintf(stderr, "unknown option: %s\n", a); usage(argv[0]); return 2; }
        else {
            target = a;
            if (nroots == roots_cap) {
                int next = roots_cap ? roots_cap * 2 : 64;
                const char **grown = realloc(roots, (size_t)next * sizeof(*roots));
                if (!grown) { perror("realloc roots"); free(roots); return 1; }
                roots = grown; roots_cap = next;
            }
            roots[nroots++] = a;
        }
    }
    if (!target) { usage(argv[0]); free(roots); return 2; }
    excludes_seal();

    if (index_mode) {
        // One root only: node ids, the fold and the region keep set are per tree.
        if (nroots != 1) { fprintf(stderr, "--index takes exactly one directory\n"); free(roots); return 2; }
        if (keep_file && idx_load_keep(keep_file) != 0) { perror(keep_file); free(roots); return 2; }
        g_profile = getenv("PROFILE") ? 1 : 0;
        g_idx_test_block = getenv("CLONESIZE_TEST_BLOCK_DIR");
        g_idx_test_busy = getenv("CLONESIZE_TEST_BUSY_DIR");
        g_idx_test_eio = getenv("CLONESIZE_TEST_EIO_DIR");
        g_idx_test_block_prefix = getenv("CLONESIZE_TEST_BLOCK_NAME_PREFIX");
        if (getenv("CLONESIZE_TEST_MAX_STUCK") && atoi(getenv("CLONESIZE_TEST_MAX_STUCK")) > 0)
            g_idx_max_stuck = atoi(getenv("CLONESIZE_TEST_MAX_STUCK"));
        // The index walk replaces workers that hang in open(), so its thread count is fixed at the start: no pacer.
        int level = start_level();
        set_level(level);
        int rc = run_index(target, g_nthreads > 0 ? g_nthreads : level_threads(level, !g_idx_private));
        free(roots);
        return rc;
    }

    if (dusize) {
        // `tools du size` runs this as a child under a deadline: open() on a protected folder can wait for the
        // user's answer to a privacy prompt, and only a process can be killed out of that wait.
        if (nroots != 1) { fprintf(stderr, "--dusize takes exactly one directory\n"); free(roots); return 2; }
        free(roots);
        char *d = clonesize_dusize_json(target, g_nthreads);
        fputs(d, stdout);
        free(d);
        return 0;
    }

    if (bigfiles || cloudfiles) {
        // Both list files below --min-bytes, which a state cannot rule out.
        if (g_big_nstates && (cloudfiles || g_big_nkeep)) {
            fprintf(stderr, "clonesize: --dir-state does not go with --cloudfiles or --keep-prefix\n");
            free(roots);
            return 2;
        }
        char *b = big_run_json(roots, nroots, g_nthreads, (unsigned long long)g_min_blocks, prune, nprune, cloudfiles);
        free(roots);
        if (!b) return 1;
        fputs(b, stdout);
        free(b);
        // A truncated listing must not read as a clean one: a non-zero exit is
        // what makes the caller fall back to its own walk.
        return g_read_errors ? 1 : 0;
    }
    free(roots);
    g_profile = getenv("PROFILE") ? 1 : 0;

    if (volume) {
        char *v = clonesize_volume_json(target);
        if (!v) { perror("getattrlist (volume)"); return 1; }
        fputs(v, stdout);
        free(v);
        return 0;
    }

    if (partners_of) {
        char *p = partners_run_json(partners_of, target, g_nthreads, topn);
        if (!p) return 1;
        fputs(p, stdout);
        free(p);
        return 0;
    }

    Result R;
    if (run_scan(target, &R) != 0) return 1;

    if (json) {
        char *j = format_json(target, &R);
        fputs(j, stdout);
        free(j);
    } else {
        print_human(target, &R, quiet);
    }
    return 0;
}
