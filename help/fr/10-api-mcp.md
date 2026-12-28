# Tokens et accès IA

## MCP et API

Ouvre Réglages puis MCP et API. Crée un token personnel avec un nom, un accès et
éventuellement une date d’expiration. « Lecture seule » est présélectionné et ne peut rien
modifier ; « Accès complet » seulement si un programme doit vraiment écrire. Le secret
s’affiche exactement une fois : copie-le tout de suite dans ton outil ; un token ne peut ensuite
être que révoqué, jamais relu. Les administrateurs de tenant voient en plus tous les tokens
de leur tenant et peuvent éteindre l’accès MCP du tenant ; les clients connectés le
perdent immédiatement.

## Connecter un client MCP

Moniki parle MCP (Model Context Protocol). Le bloc « Connecter un client » affiche l’adresse
de cette instance suivie de `/mcp`, le header Authorization et une commande Claude Code prête à
l’emploi, chacun avec un bouton de copie ; authentifie-toi avec ton token comme jeton bearer. Le
client lit le contenu comme toi ; avec un token d’accès complet il peut aussi écrire. Un token
agit en ton nom : crée-en un par outil, préfère la lecture seule et révoque-le quand
l’outil disparaît. Pour l’API normale, les tokens restent utilisables même quand MCP est
éteint.
