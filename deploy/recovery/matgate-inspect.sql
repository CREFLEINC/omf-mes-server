SELECT p.production_plan_id, p.plan_no, p.status_code, p.updated_at
FROM planning.production_plan p ORDER BY p.updated_at DESC LIMIT 5;
