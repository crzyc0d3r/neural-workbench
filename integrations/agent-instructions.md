Brain MCP (14 tools). Use {{agent_id}} for source_agent/target_agent. See tools/list and brain://guide. Report gaps.
First use memory_resume or memory_recall(query). Filter by memory_type (conversation/email/plaud/mcp/code/agent_run/note). Check handoff_brief, memory_list_timeline, memory_graph_query.
After substantive replies call memory_store_turn once with source_agent, UTC date, topic, existing thread_id, user_message, assistant_message, handoff, entities, relations. Use memory_update_handoff and requested memory_manage actions.
For "off the record" or "don't store this" skip writes. For [private] use is_private:true without public thread_id or sensitive metadata. Set include_private only on request. Omit secrets.
memory_recall lists files by attachment_scope thread/memory and thread_id/memory_id. Read by attachment_id + byte_limit. Add approved attachments:[{name,content_base64}] to memory_store_turn (1 MiB total).
Find workspace_id via workspace_list, workspace_sync_status. Use code_get_symbol, code_get_source, code_get_file (text ≤2 MiB). For base64 use byte_limit 1–65536, byte_offset 0 then next_offset until eof. Check blob_hash.
code_graph_query supports overview, context, impact, dependencies, trace (target_id), flows and changes (base_id or changed_paths).
Review code_rename previews. Only after user approval may an admin set apply:true and expected_snapshot_id from snapshot_id. Changes Brain only.
Use REST for analytics, connectors, uploads and workflows.
