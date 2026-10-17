CREATE TABLE "tunnel_device" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" varchar(100) NOT NULL,
	"key_hash" varchar(64) NOT NULL,
	"key_fingerprint" varchar(16) NOT NULL,
	"public_host" varchar(253) NOT NULL,
	"platform" varchar(50),
	"dsh_version" varchar(50),
	"status" varchar(20) DEFAULT 'active' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_seen_ip" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tunnel_enroll_code" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"code_hash" varchar(64) NOT NULL,
	"expected_name" varchar(100) NOT NULL,
	"public_host" varchar(253) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_device_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_tunnel_device_public_host" ON "tunnel_device" ("public_host") WHERE "deleted_at" is null;--> statement-breakpoint
CREATE INDEX "idx_tunnel_device_status" ON "tunnel_device" ("status");--> statement-breakpoint
CREATE INDEX "idx_tunnel_enroll_code_hash" ON "tunnel_enroll_code" ("code_hash");--> statement-breakpoint
CREATE INDEX "idx_tunnel_enroll_code_expires" ON "tunnel_enroll_code" ("expires_at");