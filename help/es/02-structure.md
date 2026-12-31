# Estructura y árbol

## Los niveles

Moniki estructura el contenido en niveles fijos: tenant, space, proyecto, libro, capítulo, página y subpágina. Los libros también pueden estar directamente bajo un tenant. Cada nivel aparece en el árbol de navegación, así siempre ves toda la estructura de tu tenant.

Los spaces contienen la wiki humana. Los vaults (si están activados) contienen los archivos para los agentes de IA.

## Las áreas SPACES y VAULTS

Cuando los vaults están activados para el tenant, el árbol se divide en dos áreas plegables con una línea entre ellas: SPACES arriba, VAULTS debajo. Los nombres de las áreas se mantienen en inglés en todos los idiomas. Cada cabecera de área tiene un `+`: nuevo space o, para los administradores del tenant, nuevo vault. Sin vaults, el árbol se ve exactamente como antes. En los vaults, las carpetas van sobre los archivos y ambos se ordenan por nombre; los archivos Markdown se muestran sin la extensión `.md`. Un clic en un archivo del vault lo abre como una página wiki para leer y, con permiso de escritura, para editar (ver la entrada de archivos del vault en Edición); las imágenes se abren en un visor y los demás anexos se descargan.

## El árbol de navegación

El árbol está visible en cada página de tu tenant. Las filas se despliegan y recogen, y el árbol recuerda qué tenías abierto. La fila actual está resaltada y se desplaza a la vista.

## Crear algo

Pasa el ratón por una fila y haz clic en el `+` que aparece. Si se permiten varios tipos, un pequeño emergente los ofrece como iconos. La fila nueva aparece en el sitio con el nombre listo para editar: Enter (o hacer clic fuera) guarda, Esc descarta. La cabecera del árbol tiene un `+` para un nuevo space. El nombre es lo único que escribes; las direcciones se generan a partir de él.

## Renombrar

Haz doble clic en una etiqueta del árbol, o selecciona la fila y pulsa F2. Enter guarda, Esc cancela.

## Mover arrastrando y soltando

Arrastra una fila y suéltala donde quieras:

- Un contorno discontinuo marca cada fila de destino válida.
- Un contorno sólido con fondo de color significa: soltar dentro de esa fila.
- Una línea corta entre dos filas significa: soltar antes o después.
- Las filas no permitidas se atenúan. Un nodo cerrado se abre solo si te quedas un momento encima, y el árbol se desplaza cerca de sus bordes.

## Copiar y mover entre spaces y vaults

Una fila también puede cruzar el separador: arrastra una fila de página, capítulo o libro sobre una fila de vault, o un archivo de vault sobre una fila de space, proyecto, libro o capítulo — las carpetas de un vault no entran al wiki. Los destinos válidos reciben el contorno discontinuo, la fila bajo el cursor se resalta y una ficha con icono y nombre sigue al puntero. Al soltar se abre un diálogo: «Copiar» (preseleccionado, Enter confirma) o «Mover», con «Cancelar» en Esc. «Mover» solo aparece cuando puedes eliminar el origen, y el diálogo enumera en pocas líneas lo que la transferencia no se lleva — por ejemplo, comentarios en línea, bloques de dos columnas o celdas de tabla combinadas—. Un archivo que entra al wiki se convierte en una página borrador, titulada por su primer encabezado o por su nombre de archivo; una página se convierte en un archivo `.md` en el vault, y sus subpáginas pueden ir acompañadas en una carpeta con el nombre de la página. Al terminar, el objeto nuevo se abre y queda seleccionado, y un aviso ofrece «Undo» durante diez segundos. Sin ratón: la opción «Copiar o mover a …» del menú de la fila abre un selector con los mismos destinos y el mismo diálogo.

## Eliminar

Abre el menú de la fila (clic derecho o los `...` de la fila), elige Eliminar y confirma. Eliminar una fila elimina todo lo que hay debajo.

## Páginas de resumen

Al abrir un space, proyecto, libro o capítulo ves su contenido como lista o mosaicos. Estos resúmenes solo sirven para navegar: crear y mover se hace en el árbol, no en el resumen.
