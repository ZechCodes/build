// MCP authority stays in Build. Pi only launches the stdio proxy.
export default function (pi) {
  pi.registerMcpServer("build", {
    command: process.env.BUILD_PI_RPC_PROXY,
    args: ["internal-pi-rpc-mcp-proxy", process.env.BUILD_PI_RPC_SOCKET],
    exposure: "direct",
    timeout: 310,
  });

  let watch;
  const stop = () => clearInterval(watch);
  pi.on("session_start", (_event, ctx) => {
    let wasActive = false;
    watch = setInterval(() => {
      const active = pi.getActiveTools().some((tool) => tool.startsWith("mcp__build__"));
      if (active && wasActive) {
        stop();
        ctx.ui.notify(process.env.BUILD_PI_RPC_READY, "info");
      }
      wasActive = active;
    }, 40);
    watch.unref();
  });
  pi.on("session_shutdown", stop);
}
