DO $$
BEGIN
    CREATE TYPE "NotificationType" AS ENUM ('RESTAURANT_SUGGESTION');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'RESTAURANT_SUGGESTION';

CREATE TABLE IF NOT EXISTS "RestaurantSuggestion" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RestaurantSuggestion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "Notification" (
    "id" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RestaurantSuggestion_orderId_restaurantId_key" ON "RestaurantSuggestion"("orderId", "restaurantId");
CREATE INDEX IF NOT EXISTS "RestaurantSuggestion_restaurantId_createdAt_idx" ON "RestaurantSuggestion"("restaurantId", "createdAt");
CREATE INDEX IF NOT EXISTS "Notification_recipientUserId_readAt_createdAt_idx" ON "Notification"("recipientUserId", "readAt", "createdAt");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RestaurantSuggestion_orderId_fkey' AND conrelid = '"RestaurantSuggestion"'::regclass) THEN
        ALTER TABLE "RestaurantSuggestion" ADD CONSTRAINT "RestaurantSuggestion_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RestaurantSuggestion_restaurantId_fkey' AND conrelid = '"RestaurantSuggestion"'::regclass) THEN
        ALTER TABLE "RestaurantSuggestion" ADD CONSTRAINT "RestaurantSuggestion_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Notification_recipientUserId_fkey' AND conrelid = '"Notification"'::regclass) THEN
        ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
