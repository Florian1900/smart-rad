# Sicherheit

SMART RAD ist für den Betrieb **im eigenen Heimnetz** gedacht (PIN-Anmeldung, keine Benutzerverwaltung).
Bitte nicht ungeschützt ins Internet stellen; für den Zugriff von unterwegs ein VPN (z. B. WireGuard) oder einen
Reverse-Proxy mit eigener Anmeldung verwenden.

## Sicherheitslücke melden

Bitte **nicht** als öffentliches Issue, sondern vertraulich über
[GitHub → Security → Report a vulnerability](https://github.com/Florian1900/smart-rad/security/advisories/new).
Beschreibe, was betroffen ist und wie man es nachvollziehen kann. Du bekommst eine Rückmeldung, sobald es geht.

## Was SMART RAD schützt

- Anmeldung mit PIN (scrypt-Hash), Sitzungs-Cookie HttpOnly/SameSite, Begrenzung von Fehlversuchen
- Schutz gegen Cross-Site-Anfragen (Origin-Prüfung, eigener Header), strenge Content-Security-Policy
- Container ohne Root, schreibgeschütztes Dateisystem, keine Linux-Capabilities
- Die Lüfterautomatik schaltet Power nur von einem bekannten Zustand aus, entprellt und nie wiederholt
