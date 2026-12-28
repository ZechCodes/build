//! Private command entry points on platforms without the OpenCode supervisor.
#[doc(hidden)]
pub mod supervisor {
    use std::io;

    pub const COMMAND: &str = "internal-opencode-supervisor";
    pub const MCP_COMMAND: &str = "internal-opencode-mcp";

    pub fn run() -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }

    pub fn bind_mcp_lifetime() -> io::Result<()> {
        Err(io::ErrorKind::Unsupported.into())
    }
}
