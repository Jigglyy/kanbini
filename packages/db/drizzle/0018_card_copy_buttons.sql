-- Copy buttons: a nullable JSON list on the card of one-click "copy this"
-- buttons an AI sets up ([{ id, label, kind: 'text', text } | { id, label,
-- kind: 'files', attachmentIds }]). null = none, so every existing row
-- keeps behaving as before.
ALTER TABLE `card` ADD `copy_buttons` text;
