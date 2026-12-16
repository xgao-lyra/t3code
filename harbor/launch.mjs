import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeFS from "node:fs";

const args = process.argv.slice(2);
const lan = args.length === 1 && args[0] === "--lan";
if (args.length && !lan) {
  console.error("Usage: ./Harbor\\ Code.command [--lan]");
  process.exit(1);
}

const home = NodePath.join(NodeOS.homedir(), "Library", "Application Support", "Harbor Code");
NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
const port = 39831;
const origin = "http://127.0.0.1:" + port;
const server = NodeURL.fileURLToPath(new URL("../apps/server/dist/bin.mjs", import.meta.url));
console.log(
  "Starting Harbor Code " +
    (lan ? "with private network access. HTTP is unencrypted." : "on this Mac only."),
);
console.log("Keep this window open. Press Control-C to stop the server.");
const child = NodeChildProcess.fork(
  server,
  [
    "--port",
    String(port),
    "--base-dir",
    home,
    "--no-browser",
    "--no-auto-bootstrap-project-from-cwd",
    ...(lan ? ["--lan"] : ["--host", "127.0.0.1"]),
  ],
  { cwd: home, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] },
);

let stopping = false;
function stop() {
  stopping = true;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
}
for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) process.on(signal, stop);

child.on("error", () =>
  console.error("Could not start Harbor Code. Run ./harbor/build and try again."),
);
child.once("exit", (code) => {
  if (!stopping) {
    console.error(
      "Harbor Code exited. Check whether another copy is running or port 39831 is busy.",
    );
    process.exitCode = code || 1;
  }
});

// Never pass the one-use pairing URL on a command line, to a log or to the clipboard.
child.once("message", (message) => {
  if (message?.type !== "harbor-open" || !URL.canParse(message.pairingUrl)) return stop();
  const url = new URL(message.pairingUrl);
  if (url.origin !== origin || url.pathname !== "/pair" || !url.hash.startsWith("#token="))
    return stop();
  const opener = NodeChildProcess.spawn(
    "/usr/bin/osascript",
    [
      "-l",
      "JavaScript",
      "-e",
      `
    ObjC.import('AppKit')
    const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
    const address = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)
    if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(address))) throw Error('Open failed')
  `,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  opener.stdin.on("error", () => {});
  opener.stdin.end(url.href);
  opener.once("close", (code) => {
    if (code !== 0) {
      console.error(
        "Could not open your default browser. Check your Mac’s browser settings and restart.",
      );
      stop();
    } else {
      console.log("Harbor Code is running at " + origin);
    }
  });
});
