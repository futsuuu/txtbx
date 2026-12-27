// One logical timeline (root or worker), with two independent clients. Sequence
// numbers are ranks among projected entries: Pi entry-ID gaps and other log IDs
// are abstracted into invalid cursor claims. The production batch size is 50.
// Snapshots cover their cut even if older entries, including the prompt, must be
// paged in separately. Text values, offsets, and HTTP buffers are not modeled.
module timeline {
  val CLIENTS = Set(1, 2)
  val MAX_HEAD = 8
  val BATCH = 2

  type Client = {
    // All phases except off own a registered socket, even before worker lookup.
    phase: str, // off | lookup | subscribe | snapshot | on
    mode: str,  // fresh | resume | invalid (reset snapshot)
    stored: int, // client's last SSE ID, retained across reconnect
    cursor: int,
    batchEnd: int, // last entry of the bounded read (writes can yield)
    reading: bool,
    empty: bool, // readAfter returned empty; delta write has not run yet
    pending: bool, // notification since the read started
    reset: bool,
    cut: int,
    snapshotText: int, // prompt rank attached to text; 0 = none
    snapshotActive: int, // active prompt at the snapshot cut
  }

  type State = {
    head: int,
    active: int,    // prompt of the currently running generation
    persisted: int, // Pi recovery state, not a source of SSE output on reopen
    live: int,      // partial produced by this process
    closing: bool,
    clients: int -> Client,
    badOrder: bool,
    badDelta: bool,
    badStale: bool,
  }

  var s: State

  val idle: Client = {
    phase: "off", mode: "fresh", stored: 0, cursor: 0, batchEnd: 0,
    reading: false, empty: false, pending: false, reset: false, cut: 0,
    snapshotText: 0, snapshotActive: 0,
  }

  action init = s' = {
    head: 0, active: 0, persisted: 0, live: 0, closing: false,
    clients: CLIENTS.mapBy(c => idle), badOrder: false, badDelta: false, badStale: false,
  }

  def withClient(c: int, cl: Client): State = { ...s, clients: s.clients.set(c, cl) }
  def disconnected(cl: Client): Client = { ...idle, stored: cl.stored }
  val closedClients = CLIENTS.mapBy(c => disconnected(s.clients.get(c)))
  val notified = CLIENTS.mapBy(c => {
    val cl = s.clients.get(c)
    if (cl.phase == "on" or cl.phase == "snapshot") { ...cl, pending: true } else cl
  })

  action appendEvent = all {
    not(s.closing),
    s.head < MAX_HEAD,
    nondet kind = Set("prompt", "complete", "other").oneOf()
    s' = if (kind == "other") { ...s, head: s.head + 1, clients: notified }
         else {
           ...s, head: s.head + 1, clients: notified, persisted: 0, live: 0,
           active: if (kind == "prompt") s.head + 1 else 0,
         },
  }

  // A resumed attempt can answer the old prompt but must produce new progress.
  action resumeWork = all {
    not(s.closing),
    s.active == 0,
    s.persisted > 0,
    s' = { ...s, active: s.persisted, persisted: 0, clients: notified },
  }

  action publishProgress = all {
    not(s.closing),
    s.active > 0,
    s' = { ...s, persisted: s.active, live: s.active, clients: notified },
  }

  // E.g. retry or abort without any projected completion entry.
  action endProgress = all {
    not(s.closing),
    s.active > 0,
    s' = { ...s, active: 0, live: 0, persisted: 0, clients: notified },
  }

  action connect(c: int): bool = all {
    not(s.closing),
    s.clients.get(c).phase == "off",
    nondet mode = Set("fresh", "resume", "invalid").oneOf()
    nondet worker = Bool.oneOf()
    s' = withClient(c, {
      ...s.clients.get(c), mode: mode, phase: if (worker) "lookup" else "subscribe",
    }),
  }

  // Successful lookup continues on the same socket. A failed lookup or a
  // disconnected socket has no stream (modeled by disconnect).
  action finishLookup(c: int): bool = all {
    s.clients.get(c).phase == "lookup",
    s' = withClient(c, { ...s.clients.get(c), phase: "subscribe" }),
  }

  action subscribe(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.phase == "subscribe",
      s' = if (cl.mode == "resume") withClient(c, {
        ...cl, phase: "on", cursor: cl.stored, batchEnd: cl.stored,
      }) else withClient(c, {
        ...cl, phase: "snapshot", cut: s.head, reset: cl.mode == "invalid",
        snapshotText: s.live, snapshotActive: s.active,
      }),
    }
  }

  action writeSnapshot(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.phase == "snapshot",
      s' = {
        ...withClient(c, {
          ...cl, phase: "on", stored: cl.cut, cursor: cl.cut, batchEnd: cl.cut,
          snapshotText: 0, snapshotActive: 0,
        }),
        badDelta: s.badDelta or cl.snapshotText > cl.cut,
        badStale: s.badStale or (cl.snapshotText > 0 and cl.snapshotText != cl.snapshotActive),
      },
    }
  }

  // Notifications from the start of an asynchronous read until the text write
  // can invalidate an empty-read fence and force another read.
  action startRead(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.phase == "on",
      cl.cursor == cl.batchEnd,
      not(cl.reading),
      not(cl.empty and not(cl.pending)),
      s' = withClient(c, { ...cl, reading: true, pending: false, empty: false }),
    }
  }

  action readBatch(c: int): bool = {
    val cl = s.clients.get(c)
    val end = if (s.head < cl.cursor + BATCH) s.head else cl.cursor + BATCH
    all {
      cl.reading,
      s' = withClient(c, { ...cl, reading: false, batchEnd: end, empty: end == cl.cursor }),
    }
  }

  action writeEvent(c: int): bool = {
    val cl = s.clients.get(c)
    val seq = cl.cursor + 1
    all {
      cl.phase == "on",
      cl.cursor < cl.batchEnd,
      s' = {
        ...withClient(c, { ...cl, cursor: seq, stored: seq }),
        badOrder: s.badOrder or seq != cl.stored + 1 or seq > s.head,
      },
    }
  }

  action writeText(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.phase == "on",
      cl.empty,
      not(cl.pending),
      // This is a synchronous write (possibly clear + delta). A later drain
      // cannot send a delta sampled before it; it only delays the next read.
      s' = {
        ...withClient(c, { ...cl, empty: false }),
        badDelta: s.badDelta or (s.live > 0 and (s.live > cl.stored or cl.stored < s.head)),
        badStale: s.badStale or (s.live > 0 and s.live != s.active),
      },
    }
  }

  action disconnect(c: int): bool = all {
    s.clients.get(c).phase != "off",
    s' = withClient(c, disconnected(s.clients.get(c))),
  }

  // Either a replacement after shutdown or a restart while work was in flight.
  action restart = s' = { ...s, closing: false, active: 0, live: 0, clients: closedClients }

  action shutdown = all {
    not(s.closing),
    s' = { ...s, closing: true, clients: closedClients },
  }

  action step = any {
    appendEvent, resumeWork, publishProgress, endProgress, restart, shutdown,
    nondet c = CLIENTS.oneOf()
    any {
      connect(c), finishLookup(c), subscribe(c), writeSnapshot(c),
      startRead(c), readBatch(c), writeEvent(c), writeText(c), disconnect(c),
    },
  }

  val invOrder = not(s.badOrder)
  val invDelta = not(s.badDelta)
  val invStale = not(s.badStale)
  val invShutdown = not(s.closing) or CLIENTS.forall(c => s.clients.get(c).phase == "off")
  val inv = invOrder and invDelta and invStale and invShutdown
}
