# Tokens et accès IA

## Tokens d'API

Ouvre Réglages puis Tokens d'API. Crée un token personnel, éventuellement avec une date d'expiration. Le secret s'affiche exactement une fois : copie-le tout de suite dans ton outil ; un token ne peut ensuite être que révoqué, jamais relu. Les administrateurs de tenant voient en plus tous les tokens de leur tenant et peuvent les révoquer.

## Connecter un client MCP

Moniki parle MCP (Model Context Protocol). Indique à ton client MCP l'adresse de cette instance Moniki suivie de `/mcp` et authentifie-le avec ton token d'API comme jeton bearer. Le client lit et écrit le contenu comme toi ; un token agit en ton nom, donc crée-en un par outil et révoque-le quand l'outil disparaît.
