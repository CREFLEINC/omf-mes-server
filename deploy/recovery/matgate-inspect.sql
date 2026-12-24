\pset pager off
SELECT gi.goods_issue_no, gi.status_code, gi.created_at AT TIME ZONE 'Asia/Seoul' AS created_kst FROM logistics.goods_issue gi WHERE gi.created_at >= '2026-12-24 09:00:00+00';
SELECT po.picking_order_no, po.status_code, po.updated_at AT TIME ZONE 'Asia/Seoul' AS upd FROM logistics.picking_order po WHERE po.picking_order_no IN ('PK-20261224-0001','PK-20261224-0004');
