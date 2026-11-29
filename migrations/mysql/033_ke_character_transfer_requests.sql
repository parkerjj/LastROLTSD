CREATE TABLE ke_character_transfer_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  aid INT UNSIGNED NOT NULL,
  cid INT UNSIGNED NOT NULL,
  nid INT UNSIGNED NOT NULL,
  source_user_id BIGINT UNSIGNED NOT NULL,
  source_bound_at BIGINT UNSIGNED NULL,
  target_user_id BIGINT UNSIGNED NOT NULL,
  status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  created_at BIGINT UNSIGNED NOT NULL,
  decided_at BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY idx_ke_transfer_inbox (source_user_id, status, id),
  KEY idx_ke_transfer_binding (aid, cid, nid, source_user_id, source_bound_at, target_user_id, status),
  CONSTRAINT fk_ke_transfer_source FOREIGN KEY (source_user_id) REFERENCES auth_users (id) ON DELETE CASCADE,
  CONSTRAINT fk_ke_transfer_target FOREIGN KEY (target_user_id) REFERENCES auth_users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
