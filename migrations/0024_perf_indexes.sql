-- Hot-path indexes for user-scoped reads and the trickier query shapes in
-- phases.ts / training-store.ts (single round-trip loads, child-table lookups).
CREATE INDEX IF NOT EXISTS `weight_readings_user_ts_idx` ON `weight_readings` (`user_email`,`ts`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `measurements_user_ts_idx` ON `measurements` (`user_email`,`ts`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meals_user_date_created_idx` ON `meals` (`user_email`,`date`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `nutrition_items_user_date_idx` ON `nutrition_items` (`user_email`,`date`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `nutrition_items_meal_idx` ON `nutrition_items` (`meal_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `photos_user_idx` ON `photos` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `ingest_tokens_user_idx` ON `ingest_tokens` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `ingest_tokens_token_hash_idx` ON `ingest_tokens` (`token_hash`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_sets_slot_week_idx` ON `meso_sets` (`slot_id`,`week`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_sets_day_idx` ON `meso_sets` (`day_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_slots_day_idx` ON `meso_slots` (`day_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_slots_user_idx` ON `meso_slots` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_days_user_idx` ON `meso_days` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_feedback_user_idx` ON `meso_feedback` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `meso_sessions_user_idx` ON `meso_sessions` (`user_email`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `agent_memories_user_created_idx` ON `agent_memories` (`user_email`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `coach_conversations_user_updated_idx` ON `coach_conversations` (`user_email`,`updated_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `coach_messages_conversation_id_idx` ON `coach_messages` (`conversation_id`,`id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `mesocycles_user_status_created_idx` ON `mesocycles` (`user_email`,`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `reminders_user_created_idx` ON `reminders` (`user_email`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `text_me_requests_status_created_idx` ON `text_me_requests` (`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `text_me_requests_phone_created_idx` ON `text_me_requests` (`phone`,`created_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oauth_application_user_idx` ON `oauth_application` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `oauth_access_token_user_idx` ON `oauth_access_token` (`user_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `phases_user_ended_idx` ON `phases` (`user_email`,`ended_date`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `linked_channels_user_kind_idx` ON `linked_channels` (`user_email`,`kind`);
