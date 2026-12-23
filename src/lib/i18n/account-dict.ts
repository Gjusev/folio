// Strings of account deletion (Settings). `es` is the source of truth; `en`
// and `de` are typed against it.

const es = {
  "settings.delete.title": "Eliminar la cuenta",
  "settings.delete.desc":
    "Borra tu cuenta, tus proyectos, tu biblioteca y tus claves de este servidor. Tus coautores también pierden los proyectos que son tuyos. No se puede deshacer: exporta antes lo que quieras conservar.",
  "settings.delete.start": "Eliminar mi cuenta",
  "settings.delete.password": "Escribe tu contraseña para confirmar",
  "settings.delete.confirm": "Eliminar para siempre",
  "api.account.password": "La contraseña no es correcta",
};

const en: Record<keyof typeof es, string> = {
  "settings.delete.title": "Delete account",
  "settings.delete.desc":
    "Removes your account, projects, library and keys from this server. Co-authors also lose the projects you own. This cannot be undone, so export what you want to keep first.",
  "settings.delete.start": "Delete my account",
  "settings.delete.password": "Type your password to confirm",
  "settings.delete.confirm": "Delete for good",
  "api.account.password": "The password is not correct",
};

const de: Record<keyof typeof es, string> = {
  "settings.delete.title": "Konto löschen",
  "settings.delete.desc":
    "Entfernt dein Konto, deine Projekte, deine Bibliothek und deine Schlüssel von diesem Server. Auch deine Mitautoren verlieren die Projekte, die dir gehören. Das lässt sich nicht rückgängig machen: Exportiere vorher, was du behalten willst.",
  "settings.delete.start": "Mein Konto löschen",
  "settings.delete.password": "Gib zur Bestätigung dein Passwort ein",
  "settings.delete.confirm": "Endgültig löschen",
  "api.account.password": "Das Passwort ist nicht korrekt",
};

export const accountDict = { es, en, de };
