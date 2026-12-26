//! MCP stdio server 入口：`booth mcp`。
//!
//! 工具实现复用 `engine`；stdio 是唯一传输，stdout 只允许 JSON-RPC 帧。

mod tools;

use rmcp::ServiceExt;
use rmcp::transport::stdio;

pub async fn run() -> anyhow::Result<()> {
    let service = tools::BoothServer::new();
    let server = service.serve(stdio()).await?;
    server.waiting().await?;
    Ok(())
}
