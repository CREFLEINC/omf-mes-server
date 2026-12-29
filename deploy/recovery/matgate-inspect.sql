\pset pager off
\echo == MIR 줄 180
SELECT rl.material_issue_request_line_id, rl.material_issue_request_id, rl.requested_qty, rl.issued_qty, rl.required_qty, rl.package_qty, rl.cart_load_qty
FROM logistics.material_issue_request_line rl WHERE rl.material_issue_request_line_id = 180;
