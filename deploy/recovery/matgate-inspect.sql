SELECT cv.code, cv.code_name, cv.name_vi, cv.display_order, cv.is_active
  FROM mdm.code_value cv JOIN mdm.code_group cg ON cg.code_group_id = cv.code_group_id
 WHERE cg.group_code = 'REISSUE_REASON' AND cv.code = 'RETURN';
