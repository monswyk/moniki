# Sauvegarde et restauration

## Télécharger une sauvegarde

Ouvre Réglages puis Sauvegarde. La page liste chaque domaine que tu peux sauvegarder — il faut des droits d'administrateur sur au moins l'un d'eux. Choisis un domaine et télécharge son archive. L'archive contient la structure, les pages, les versions et les pièces jointes du domaine — et, si le domaine contient des vaults, leurs dossiers, fichiers, versions, pièces jointes et rôles. Un vault apparaît aussi seul : avec des droits d'administrateur sur un vault, tu télécharges ce vault seul, même quand la fonction vaults est désactivée pour ton tenant.

## Vaults dans l'archive

Les fichiers Markdown sont stockés de façon lisible : chaque fichier se trouve en `.md` sur son vrai chemin de dossier, avec un fichier `.json` à côté contenant versions et protections. Une archive créée avant les vaults se restaure toujours — et elle ne supprime jamais les vaults existants.

## Restaurer une sauvegarde

Téléverse une archive, vérifie l'aperçu de ce qui sera remplacé et confirme avec le mot affiché. Avant tout remplacement, Moniki enregistre automatiquement l'état actuel en sauvegarde préalable à la restauration.

## Préserver les archives

Une archive de sauvegarde contient des données de comptes, y compris des empreintes de mots de passe. Traite le fichier comme un mot de passe : range-le en lieu sûr et supprime les copies inutiles.
