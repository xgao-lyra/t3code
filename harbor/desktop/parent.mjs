// A crashed or force-quit desktop must not leave a network listener behind.
if (process.connected) {
  process.once("disconnect", () => process.kill(process.pid, "SIGTERM"));
}
