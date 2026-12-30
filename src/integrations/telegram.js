'use strict';

function createTelegram(external, token) {
  function send(chatId, text) {
    return external(`https://api.telegram.org/bot${token}/sendMessage`, {chat_id:chatId, text});
  }
  function setWebhook(url, secret) {
    return external(`https://api.telegram.org/bot${token}/setWebhook`, {url, secret_token:secret, allowed_updates:['message'], drop_pending_updates:false});
  }
  function getMe() {
    return external(`https://api.telegram.org/bot${token}/getMe`, {});
  }
  function getWebhookInfo() {
    return external(`https://api.telegram.org/bot${token}/getWebhookInfo`, {});
  }
  function deleteWebhook() {
    return external(`https://api.telegram.org/bot${token}/deleteWebhook`, {drop_pending_updates:false});
  }
  return {send, setWebhook, getMe, getWebhookInfo, deleteWebhook};
}
module.exports = {createTelegram};
