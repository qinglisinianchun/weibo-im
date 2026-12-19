export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.WEIBO_DESKTOP_PARENT_PID) {
    const { startGroupArchive } = await import("@/server/im/group-archive");
    startGroupArchive();
  }
}
