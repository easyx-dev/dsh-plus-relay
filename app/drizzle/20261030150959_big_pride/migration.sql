CREATE TABLE `admin_role` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`slug` text NOT NULL UNIQUE,
	`permissions` text DEFAULT '[]' NOT NULL,
	`description` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `admin_user` (
	`id` text PRIMARY KEY,
	`username` text NOT NULL UNIQUE,
	`email` text NOT NULL UNIQUE,
	`password_hash` text NOT NULL,
	`avatar` text,
	`admin_role_ids` text DEFAULT '[]' NOT NULL,
	`is_root` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_login_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `captcha_code` (
	`id` text PRIMARY KEY,
	`type` text NOT NULL,
	`target` text NOT NULL,
	`code` text NOT NULL,
	`used` integer DEFAULT false NOT NULL,
	`expired_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `client_role` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`slug` text NOT NULL UNIQUE,
	`permissions` text DEFAULT '[]' NOT NULL,
	`description` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `client_user` (
	`id` text PRIMARY KEY,
	`username` text NOT NULL UNIQUE,
	`email` text NOT NULL UNIQUE,
	`password_hash` text NOT NULL,
	`avatar` text,
	`client_role_ids` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`last_login_at` integer,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `content_translation` (
	`id` text PRIMARY KEY,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`field_name` text NOT NULL,
	`locale` text NOT NULL,
	`value` text NOT NULL,
	`value_type` text DEFAULT 'text' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	CONSTRAINT `uq_ct_entity_field_locale` UNIQUE(`entity_type`,`entity_id`,`field_name`,`locale`)
);
--> statement-breakpoint
CREATE TABLE `dict` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`slug` text NOT NULL UNIQUE,
	`description` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `dict_item` (
	`id` text PRIMARY KEY,
	`dict_slug` text NOT NULL,
	`label` text NOT NULL,
	`value` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`extra_type` text,
	`extra` text,
	`color` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_dict_item_dict_slug_dict_slug_fk` FOREIGN KEY (`dict_slug`) REFERENCES `dict`(`slug`) ON UPDATE CASCADE
);
--> statement-breakpoint
CREATE TABLE `file` (
	`id` text PRIMARY KEY,
	`sha256` text NOT NULL,
	`original_name` text NOT NULL,
	`stored_name` text NOT NULL,
	`mime_type` text NOT NULL,
	`size` integer NOT NULL,
	`path` text NOT NULL,
	`width` integer,
	`height` integer,
	`tags` text,
	`status` text DEFAULT 'temp' NOT NULL,
	`expired_at` integer,
	`created_by_type` text,
	`created_by_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `message` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`user_type` text NOT NULL,
	`title` text NOT NULL,
	`content` text,
	`type` text DEFAULT 'system' NOT NULL,
	`status` text DEFAULT 'unread' NOT NULL,
	`related_link` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `news` (
	`id` text PRIMARY KEY,
	`title` text NOT NULL,
	`slug` text NOT NULL UNIQUE,
	`description` text,
	`content` text,
	`cover_image_id` text,
	`external_url` text,
	`is_published` integer DEFAULT false NOT NULL,
	`published_at` integer,
	`is_pinned` integer DEFAULT false NOT NULL,
	`is_recommended` integer DEFAULT false NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_by_id` text,
	`updated_by_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer,
	CONSTRAINT `fk_news_cover_image_id_file_id_fk` FOREIGN KEY (`cover_image_id`) REFERENCES `file`(`id`),
	CONSTRAINT `fk_news_created_by_id_admin_user_id_fk` FOREIGN KEY (`created_by_id`) REFERENCES `admin_user`(`id`),
	CONSTRAINT `fk_news_updated_by_id_admin_user_id_fk` FOREIGN KEY (`updated_by_id`) REFERENCES `admin_user`(`id`)
);
--> statement-breakpoint
CREATE TABLE `operation_log` (
	`id` text PRIMARY KEY,
	`request_id` text,
	`operator_id` text,
	`operator_name` text NOT NULL,
	`operator_type` text DEFAULT 'admin' NOT NULL,
	`module` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text,
	`target_name` text,
	`detail` text,
	`createdAt` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `system_config` (
	`id` text PRIMARY KEY,
	`key` text NOT NULL UNIQUE,
	`value` text NOT NULL,
	`client_visible` integer DEFAULT false NOT NULL,
	`is_secret` integer DEFAULT false NOT NULL,
	`value_type` text,
	`group_name` text,
	`description` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `track_event` (
	`id` text PRIMARY KEY,
	`time` integer NOT NULL,
	`user_id` text,
	`session_id` text NOT NULL,
	`name` text NOT NULL,
	`properties` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `track_event_meta` (
	`name` text PRIMARY KEY,
	`label` text NOT NULL,
	`category` text NOT NULL,
	`description` text,
	`is_preset` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `track_property_meta` (
	`key` text PRIMARY KEY,
	`label` text NOT NULL,
	`data_type` text DEFAULT 'string' NOT NULL,
	`description` text,
	`is_preset` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tunnel_bind_code` (
	`id` text PRIMARY KEY,
	`code_hash` text NOT NULL,
	`code_prefix` text NOT NULL,
	`requested_name` text NOT NULL,
	`platform` text,
	`dsh_version` text,
	`expires_at` integer NOT NULL,
	`approved_by_user_id` text,
	`approved_at` integer,
	`claimed_at` integer,
	`device_id` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tunnel_device` (
	`id` text PRIMARY KEY,
	`owner_user_id` text,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_fingerprint` text NOT NULL,
	`platform` text,
	`dsh_version` text,
	`status` text DEFAULT 'active' NOT NULL,
	`last_seen_at` integer,
	`last_seen_ip` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `tunnel_enroll_code` (
	`id` text PRIMARY KEY,
	`code_hash` text NOT NULL,
	`expected_name` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_device_id` text,
	`created_by` text,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `ui_translation` (
	`id` text PRIMARY KEY,
	`locale` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`value_type` text DEFAULT 'input' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	CONSTRAINT `uq_ui_trans_locale_key` UNIQUE(`locale`,`key`)
);
--> statement-breakpoint
CREATE TABLE `user_config` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`user_type` text NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)) NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_admin_user_single_root` ON `admin_user` (`is_root`) WHERE "admin_user"."is_root" = true;--> statement-breakpoint
CREATE INDEX `idx_captcha_target_type` ON `captcha_code` (`target`,`type`);--> statement-breakpoint
CREATE INDEX `idx_ct_entity_locale` ON `content_translation` (`entity_type`,`entity_id`,`locale`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_dict_item_dict_slug_value` ON `dict_item` (`dict_slug`,`value`);--> statement-breakpoint
CREATE INDEX `idx_file_sha256` ON `file` (`sha256`);--> statement-breakpoint
CREATE INDEX `idx_message_user` ON `message` (`user_type`,`user_id`);--> statement-breakpoint
CREATE INDEX `idx_news_created_at` ON `news` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_operation_log_module` ON `operation_log` (`module`);--> statement-breakpoint
CREATE INDEX `idx_operation_log_operator` ON `operation_log` (`operator_id`);--> statement-breakpoint
CREATE INDEX `idx_operation_log_created_at` ON `operation_log` (`createdAt`);--> statement-breakpoint
CREATE INDEX `idx_system_config_group` ON `system_config` (`group_name`);--> statement-breakpoint
CREATE INDEX `idx_track_event_time` ON `track_event` (`time`);--> statement-breakpoint
CREATE INDEX `idx_track_event_name_time` ON `track_event` (`name`,`time`);--> statement-breakpoint
CREATE INDEX `idx_track_event_user_id` ON `track_event` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_track_event_session_id` ON `track_event` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_track_event_created_at` ON `track_event` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_bind_code_hash` ON `tunnel_bind_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_bind_code_expires` ON `tunnel_bind_code` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_device_status` ON `tunnel_device` (`status`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_device_owner` ON `tunnel_device` (`owner_user_id`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_enroll_code_hash` ON `tunnel_enroll_code` (`code_hash`);--> statement-breakpoint
CREATE INDEX `idx_tunnel_enroll_code_expires` ON `tunnel_enroll_code` (`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_user_config_user` ON `user_config` (`user_type`,`user_id`);