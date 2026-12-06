CREATE TABLE "RoomAssignment" (
  "id" TEXT NOT NULL,
  "stayId" TEXT NOT NULL,
  "roomId" TEXT NOT NULL,
  "checkInDate" DATE NOT NULL,
  "expectedCheckOut" DATE NOT NULL,
  "actualCheckOut" DATE,
  "status" "StayStatus" NOT NULL DEFAULT 'IN_HOUSE',
  "nightlyRate" DECIMAL(10,2) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RoomAssignment_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "FolioItem" ADD COLUMN "roomAssignmentId" TEXT;

-- Preserve every existing single-room stay as one assignment.
INSERT INTO "RoomAssignment" (
  "id", "stayId", "roomId", "checkInDate", "expectedCheckOut",
  "actualCheckOut", "status", "nightlyRate", "createdAt"
)
SELECT
  'legacy-' || s."id", s."id", s."roomId",
  (s."checkInAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Addis_Ababa')::date,
  s."expectedCheckOut",
  CASE WHEN s."checkOutAt" IS NULL THEN NULL ELSE (s."checkOutAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Addis_Ababa')::date END,
  s."status", s."nightlyRate", s."checkInAt"
FROM "Stay" s;

-- Existing room charges belonged to the only room on their stay.
UPDATE "FolioItem" fi
SET "roomAssignmentId" = 'legacy-' || f."stayId"
FROM "Folio" f
WHERE fi."folioId" = f."id" AND fi."type" = 'ROOM_CHARGE';

CREATE INDEX "RoomAssignment_stayId_status_idx" ON "RoomAssignment"("stayId", "status");
CREATE INDEX "RoomAssignment_roomId_status_checkInDate_expectedCheckOut_idx"
  ON "RoomAssignment"("roomId", "status", "checkInDate", "expectedCheckOut");
CREATE INDEX "FolioItem_roomAssignmentId_idx" ON "FolioItem"("roomAssignmentId");

ALTER TABLE "RoomAssignment" ADD CONSTRAINT "RoomAssignment_stayId_fkey"
  FOREIGN KEY ("stayId") REFERENCES "Stay"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RoomAssignment" ADD CONSTRAINT "RoomAssignment_roomId_fkey"
  FOREIGN KEY ("roomId") REFERENCES "Room"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FolioItem" ADD CONSTRAINT "FolioItem_roomAssignmentId_fkey"
  FOREIGN KEY ("roomAssignmentId") REFERENCES "RoomAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
