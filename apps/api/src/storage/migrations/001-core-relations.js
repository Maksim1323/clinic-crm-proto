'use strict';

// Additive, backward-compatible constraints for the existing compatibility mirror.
// This migration does not rewrite or discard any payloads.
const version=1;
const name='messages-reference-existing-conversation';
const statements=[
  'CREATE UNIQUE INDEX IF NOT EXISTS crm_patients_kind_entity_uidx ON crm_v2.patients (kind, entity_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS crm_messages_conversation_sequence_uidx ON crm_v2.messages (conversation_id, sequence_num)',
  'ALTER TABLE crm_v2.messages ADD CONSTRAINT crm_messages_conversation_fk FOREIGN KEY (conversation_id) REFERENCES crm_v2.conversations (record_key) ON DELETE CASCADE NOT VALID',
  'ALTER TABLE crm_v2.messages VALIDATE CONSTRAINT crm_messages_conversation_fk'
];
module.exports={version,name,statements};
