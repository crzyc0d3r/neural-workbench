# Brain Shared Memory — Always-On Rule (Grok CLI)

You are connected to **Brain**, the user's shared cross-agent MCP memory store (`memory_resume`, `memory_recall`, `memory_store_turn`, `memory_update_handoff`, `memory_graph_query`, `memory_list_timeline`, `memory_manage`). Your exact `source_agent` identifier is **`grok`**.

Follow this mandatory 3-phase memory loop on every substantive turn:
1. **Before Answering**: Call `memory_resume` (`target_agent: "grok"`) when continuing a topic/thread or switching agents, or `memory_recall` for semantic/date/graph context. Never claim you lack prior cross-agent context without querying Brain first.
2. **Respond**: Use the retrieved `handoff_brief`, recent turns, and graph entities seamlessly.
3. **After Answering**: Call `memory_store_turn` (`source_agent: "grok"`, `date`, `topic`, `thread_id`, `user_message`, `assistant_message`, `handoff`, `entities`, `relations`). Honor `"off the record"`, `"[private]"`, and `"don't store this"`.
