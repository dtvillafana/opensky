const { basename } = require("node:path");
const fs = require("node:fs/promises");

// Ask only for local identifiers and layout. In particular, don't read the
// command line, pane contents, titles, session names or scrollback.
const format = [
  "#{client_pid} #{pane_pid} #{pid} #{session_id} #{window_id} #{pane_id}",
  "#{client_width} #{client_height} #{pane_width} #{pane_height}",
  "#{cursor_x} #{cursor_y} #{client_activity} #{pane_left} #{pane_top}",
  "#{window_width} #{window_height} #{client_flags}",
  "#{client_key_table} #{client_prefix} #{client_readonly} #{pane_in_mode}",
  "#{pane_dead} #{pane_input_off} #{alternate_on} #{cursor_flag} #{pane_active}",
  "#{status-position}",
].join(" ");

// The pane can start a program directly, or a shell can give its terminal
// to another foreground process group. Bind the job, not just its launcher.
async function processAt(files, pid) {
  const [stat, exe] = await Promise.all([
    files.readFile(`/proc/${pid}/stat`, "utf8"),
    files.readlink(`/proc/${pid}/exe`),
  ]);
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  const [, parent, group, , device, active] = fields;
  if (!/^[1-9]\d*$/.test(active) || !fields[19]) return null;
  const major = (Number(device) >> 8) & 0xfff;
  if (major < 136 || major > 143) return null;
  return {
    name: basename(exe).replace(/^\.(.+)-wrapped$/, "$1"),
    tty: (major - 136) * 256 + (Number(device) & 255),
    parent,
    active,
    foreground: group === pid && active === pid,
    session: fields[3],
    exe,
    start: fields[19],
  };
}

// A window PID alone is ambiguous when a terminal hosts multiple tabs.
async function terminal(files, pid) {
  const dir = `/proc/${pid}/fdinfo`;
  const names = await files.readdir(dir);
  if (names.length > 512) return null;
  const indexes = await Promise.all(
    names.map(async (name) => {
      const info = await files.readFile(`${dir}/${name}`, "utf8");
      return /^tty-index:\s*(\d+)$/m.exec(info)?.[1];
    }),
  );
  const masters = new Set(indexes.filter(Boolean));
  return masters.size === 1 ? Number([...masters][0]) : null;
}

// One interactive tmux client, either in the terminal itself or on the
// PTY Agent Deck forwards to it. Control clients never receive typing.
async function terminalPrompt(pid, exec, signal, files = fs) {
  try {
    const data = await exec(
      "tmux",
      [
        "-N",
        "list-clients",
        "-f",
        "#{==:#{client_control_mode},0}",
        "-F",
        format,
      ],
      undefined,
      signal,
    );
    const line = data.toString().trim();
    // Reject multiple clients, missing fields, prefix keys, copy mode,
    // read-only or dead panes, a hidden cursor and an inactive pane.
    // Require the alternate screen: ordinary shell prompts don't qualify.
    if (
      !/^\d+ \d+ \d+ \$\d+ @\d+ %\d+ (?:\d+ ){11}[\w,-]+ root 0 0 0 0 0 1 1 1 bottom$/.test(
        line,
      )
    )
      return null;
    const parts = line.split(" ");
    const [client, pane, server, session, window, id] = parts;
    const [
      width,
      rows,
      columns,
      height,
      x,
      y,
      activity,
      left,
      top,
      windowWidth,
      windowHeight,
    ] = parts.slice(6, 17).map(Number);
    const flags = parts[17].split(",");
    if (
      !flags.includes("attached") ||
      !flags.includes("focused") ||
      flags.includes("suspended") ||
      width !== windowWidth ||
      height < 4 ||
      rows - windowHeight < 0 ||
      rows - windowHeight > 1 ||
      top + height > windowHeight ||
      left + columns > width ||
      x >= columns ||
      y >= height
    )
      return null;
    const [mux, leader] = await Promise.all([
      processAt(files, client),
      processAt(files, pane),
    ]);
    if (!mux?.foreground || mux.name !== "tmux" || leader?.parent !== server)
      return null;
    const job =
      leader.active === pane ? leader : await processAt(files, leader.active);
    if (
      !job?.foreground ||
      job.tty !== leader.tty ||
      job.session !== leader.session
    )
      return null;
    const tty = await terminal(files, pid);
    if (tty == null) return null;
    if (tty !== mux.tty) {
      const deck = await processAt(files, mux.parent);
      if (
        !deck?.foreground ||
        deck.name !== "agent-deck" ||
        tty !== deck.tty ||
        (await terminal(files, mux.parent)) !== mux.tty
      )
        return null;
    }
    signal?.throwIfAborted();
    return {
      id: JSON.stringify([
        client,
        mux.start,
        server,
        session,
        window,
        id,
        pane,
        leader.start,
        job.active,
        job.start,
        job.exe,
        width,
        rows,
        columns,
        height,
        left,
        top,
        y,
      ]),
      x,
      y: top + y,
      rows,
      columns,
      left,
      top,
      height,
      width,
      activity,
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

module.exports = { terminalPrompt };
