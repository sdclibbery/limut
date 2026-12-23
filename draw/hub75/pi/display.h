/* display.h - all of the display's state, and the protocol state machine over it.
 *
 * session.c implements PROTOCOL.md §5, §6, §7, §8, §9, §10 and §12 against this struct;
 * net.c owns the sockets and calls in; main.c owns the loop.
 */
#ifndef HUB75_DISPLAY_H
#define HUB75_DISPLAY_H

#include "cache.h"
#include "compile_guard.h"
#include "codec.h"
#include "json.h"
#include "output.h"
#include "pacing.h"
#include "render.h"
#include "ws.h"

#define HUB75_PROTO   1
#define MAX_LAYER_TEX 16

enum { FEEDBACK_NONE = 0, FEEDBACK_HISTORY = 1, FEEDBACK_PYRAMID = 2 };

typedef struct {
    int  unit;
    int  sampler;      /* 2 or 3 */
    int  feedback;     /* FEEDBACK_*: the layer's own previous frame or its blur pyramid (§7.2), naming no asset */
    char asset[17];
} layer_tex;

typedef struct display display;

struct display {
    /* configuration */
    char  name[64];
    int   w, h;
    int   port;
    int   verbose;
    float gamma;
    char  node[128];

    cache     cache;
    renderer *r;              /* NULL when there is no GPU; the daemon still runs */
    cguard    guard;          /* compiles are tried in a child first, so a driver bug cannot kill us */
    int       guardReady;     /* the helper answered a probe compile: it is really guarding, not just alive */
    /* One program in the helper and at most one waiting, the newest: anything it displaces has
     * been superseded by a later edit. */
    prog_entry *compiling, *waiting;
    double    compileStart;
    output_t  out;
    int       maxTextureSize; /* what /info advertises and what a lut is checked against */

    /* the one visible layer (§7.2 — version 1 has exactly one, id 0) */
    int       layerBound;
    char      layerProg[17];
    layer_tex layerTex[MAX_LAYER_TEX];
    int       nLayerTex;

    float dim;
    int   testPattern;

    /* The IDLE pattern: what is drawn when nothing is bound, instead of black. Distinct from
     * testPattern, which overrides a bound layer (§10); this one yields to it. PATTERN_OFF
     * restores the historical opaque black. */
    int         idlePattern;
    int   needsRedraw;        /* a dim/test/unlayer change with no frames flowing */

    /* session (§5) — one at a time */
    ws_conn *conn;
    int      sessions;
    char     sessionId[16];
    char     clientName[64];

    /* the single asset in flight (§6.2) */
    struct {
        int      active;
        char     id[17];
        int      kind, dims, size;
        size_t   bytes;
        int      chunks, next;
        uint8_t *data;
        size_t   got;
    } pending;

    /* the latest undrawn frame; last-write-wins (§12.1) */
    int         haveFrame;
    codec_frame frame;
    long long   lastSeq;      /* -1 before the first frame of a session */

    /* telemetry (§11) */
    unsigned long long rendered, dropped, stale, held;
    /* The last program compile: in the helper while the loop runs on, then this process's own build
     * and first draw of it. The last two stop the loop, so they are what the wall can feel. */
    double             compileGuardMs, compileBuildMs, compileDrawMs;
    double             renderMs;
    int                fps;
    unsigned long long fpsMark;

    /* Pacing (see pacing.h): the intervals that decide whether the wall looks smooth. `pace` is
     * the window in progress; `paceRpt` is the last completed second, and is what /debug and the
     * `stat` message report. Rolled by display_tick alongside `fps`. */
    pace_set    pace, paceRpt;
    double      lastHostTime;    /* < 0 before the first frame of a session */
    double             temp;
    unsigned           throttled;
    double             throttledAt;

    uint8_t *scratch;         /* w*h*4: the rendered frame, before the output stage */
};

int  display_init(display *d, char *err, size_t errCap);
void display_free(display *d);

/* ws callbacks */
void display_on_text(display *d, ws_conn *c, const char *text, size_t n);
void display_on_binary(display *d, ws_conn *c, const uint8_t *p, size_t n);
void display_on_close(display *d, ws_conn *c);

/* Step 1b: collect a finished compile and acknowledge it. */
void display_compile_poll(display *d);

/* Step 2 of the loop: draw the pending frame, if there is one. */
void display_draw(display *d);

/* Step 2b: nothing was drawn this pass, so re-send what the panels are already showing rather than
 * leaving the card unfed. See output_resend. */
void display_hold(display *d);

/* Step 3: once a second, stat and ping. */
void display_tick(display *d, double now);

/* The /info body of §4. */
void display_info_json(display *d, strbuf *b);

/* Internal state for the /debug route. Not part of the protocol; see session.c. */
void display_debug_json(display *d, strbuf *b);

double now_seconds(void);

#endif
