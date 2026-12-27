-- Chat list preview must never block sending a long message.
ALTER TABLE chat_threads
  MODIFY COLUMN last_message_preview TEXT NULL;
