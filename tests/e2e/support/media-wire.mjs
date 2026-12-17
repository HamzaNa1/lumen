import { app, ipcMain } from "electron";

// Intercept one command or reply while the real media element and watch controller run.
let mode = null;
let speed = null;
let captured = null;
let release = null;
let generation = 0;
const commands = [];
const expired = [];
const hold = (entry, deliver) => {
  mode = null;
  captured = entry;
  entry.outcome = "held";
  const deadline = AbortSignal.timeout(4000);
  const expire = () => {
    expired.push(entry.id);
    release();
  };
  deadline.addEventListener("abort", expire, { once: true });
  release = () => {
    deadline.removeEventListener("abort", expire);
    release = null;
    entry.outcome = "released";
    deliver();
  };
};

// Let a genuine progress update reach the renderer while its pause request is in flight.
const handle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => {
  if (channel !== "player:pause") return handle(channel, handler);
  handle(channel, async (event, input) => {
    if (mode === "hold-pause-request" && input.paused)
      await new Promise((resolve) =>
        hold({ id: -1, generation, command: channel, paused: true, error: null }, resolve),
      );
    return handler(event, input);
  });
};

app.on("web-contents-created", (_event, contents) => {
  const send = contents.send.bind(contents);
  contents.send = (channel, ...args) => {
    if (channel !== "media:command") return send(channel, ...args);
    const [revision, id, command] = args;
    generation = revision;
    const entry = {
      id,
      generation,
      command: command.kind,
      paused: command.paused,
      speed: command.speed,
      outcome: "sent",
      error: null,
    };
    commands.push(entry);
    if (
      (mode === "hold-stop" && command.kind === "stop") ||
      (mode === "hold-unpause" && command.kind === "pause" && !command.paused)
    )
      return hold(entry, () => send(channel, ...args));
    if (command.kind === "speed" && command.speed === speed) {
      if (mode === "hold-speed") return hold(entry, () => send(channel, ...args));
      if (mode === "fail-speed") {
        mode = null;
        entry.outcome = "rejected";
        ipcMain.emit(
          "media:reply",
          { sender: contents },
          { id, generation, sample: null, error: "network" },
        );
        return;
      }
    }
    return send(channel, ...args);
  };
});
const emit = ipcMain.emit.bind(ipcMain);
ipcMain.emit = (channel, ...args) => {
  if (channel === "media:reply") {
    const reply = args[1];
    const entry = commands.findLast((item) => item.id === reply.id);
    if (entry) {
      entry.error = reply.error ?? "success";
      if (mode === "hold-sample" && entry.command === "sample")
        return hold(entry, () => emit(channel, ...args));
    }
  }
  return emit(channel, ...args);
};

globalThis.__lumenMediaWire = {
  arm(next, rate) {
    if (mode || release) throw new Error("Release the previous fault before arming");
    mode = next;
    speed = rate;
    captured = null;
    return commands.at(-1)?.id ?? 0;
  },
  release() {
    mode = null;
    release?.();
  },
  snapshot() {
    return { captured, commands, expired };
  },
  crash(contents) {
    ipcMain.emit(
      "media:reply",
      { sender: contents },
      { id: 0, generation, sample: null, error: "network" },
    );
  },
};
