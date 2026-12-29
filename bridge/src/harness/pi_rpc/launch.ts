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
    watch = setInterval(() => {
      if (pi.getActiveTools().some((tool) => tool.startsWith("mcp__build__"))) {
        stop();
        ctx.ui.notify(process.env.BUILD_PI_RPC_READY, "info");
      }
    }, 40);
    watch.unref();
  });
  pi.on("session_shutdown", stop);
}
