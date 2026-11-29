const express = require('express');
const router = express.Router();
const pool = require('../db');
const { resolverPagos, insertarPagos, actualizarPagos } = require('../utils/pagosVenta');

// 0. Límites del calendario: primer día del mes de la primera venta y
//    último día del mes de la última venta (ajuste UTC -5). Texto 'YYYY-MM-DD'
//    para evitar desfases de zona horaria al serializar a JSON.
// Petición: GET /api/fila_venta/limites-fechas/:id_inventario
router.get('/limites-fechas/:id_inventario', async (req, res) => {
    const { id_inventario } = req.params;

    try {
        const resultado = await pool.query(
            `SELECT
                to_char(
                    date_trunc('month', MIN(fecha_venta) - INTERVAL '5 hours')::date,
                    'YYYY-MM-DD'
                ) AS fecha_primera_venta,
                to_char(
                    (date_trunc('month', MAX(fecha_venta) - INTERVAL '5 hours')
                        + INTERVAL '1 month' - INTERVAL '1 day')::date,
                    'YYYY-MM-DD'
                ) AS fecha_ultima_venta
             FROM fila_venta
             WHERE id_inventario = $1`,
            [id_inventario]
        );

        const fila = resultado.rows[0] || {};
        res.json({
            fecha_primera_venta: fila.fecha_primera_venta || null,
            fecha_ultima_venta: fila.fecha_ultima_venta || null
        });
    } catch (error) {
        console.error('Error en GET /api/fila_venta/limites-fechas:', error.message);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// 1. Listar ventas por ID de inventario con filtro opcional por RANGO de fechas (YYYY-MM-DD)
// Petición: GET /api/fila_venta/inventario/:id_inventario?fecha_inicio=2026-08-24&fecha_fin=2026-08-30
// (Compatibilidad: ?fecha=YYYY-MM-DD sigue funcionando como un solo día)
router.get('/inventario/:id_inventario', async (req, res) => {
    const { id_inventario } = req.params;
    const { fecha, fecha_inicio, fecha_fin } = req.query;

    // Si solo llega una de las dos fechas, se usa como día único
    const inicio = fecha_inicio || fecha_fin || fecha || null;
    const fin = fecha_fin || fecha_inicio || fecha || null;

    try {
        let queryText = `
      SELECT 
        fv.id_fila_venta,
        fv.id_venta,
        fv.id_inventario,
        fv.id_calzado,
        fv.cantidad,
        fv.talla,
        fv.colores,
        c2.nombre AS color_nombre,
        fv.taco,
        fv.plataforma,
        fv.precio_venta_total,
        fv.metodo_pago,
        fv.lugar_venta,
        fv.usuario_creacion,
        fv.email_user,
        fv.fecha_creacion,
        fv.fecha_venta,
        fv.descripcion_muestra,
        c.nombre AS calzado_nombre,
        c.icono AS calzado_icono,
        dm.id_dueno_muestra,
        dm.nombre AS dueno_muestra_nombre,
        t.id_tienda,
        t.nombre AS tienda_nombre
      FROM fila_venta fv
      INNER JOIN colores c2 ON c2.id_color::text = fv.colores AND c2.id_inventario = fv.id_inventario
      INNER JOIN calzado c ON c.id_calzado = fv.id_calzado
      LEFT JOIN tienda t on fv.id_tienda = t.id_tienda
      LEFT JOIN dueno_muestra dm 
        ON dm.id_inventario = fv.id_inventario 
       AND dm.id_dueno_muestra = fv.id_dueno_muestra
      WHERE fv.id_inventario = $1
    `;

        const queryParams = [id_inventario];

        if (inicio && fin) {
            // Convierte fecha_venta a hora Perú (UTC-5) y compara solo el día (inclusivo)
            queryText += ` AND (fv.fecha_venta - INTERVAL '5 hours')::date BETWEEN $2::date AND $3::date`;
            queryParams.push(inicio, fin);
        }

        queryText += ` ORDER BY fv.fecha_venta DESC`;

        const resultado = await pool.query(queryText, queryParams);
        res.json(resultado.rows);
    } catch (error) {
        console.error('Error en GET /api/fila_venta/inventario:', error.message);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// 1.1 Desglose de pagos de una venta (se usa al editar)
// Petición: GET /api/fila_venta/:id_fila_venta/pagos
router.get('/:id_fila_venta/pagos', async (req, res) => {
    const { id_fila_venta } = req.params;

    try {
        const resultado = await pool.query(
            `SELECT metodo_pago, monto
             FROM venta_pago
             WHERE id_fila_venta = $1
             ORDER BY id_venta_pago`,
            [id_fila_venta]
        );
        res.json(resultado.rows);
    } catch (error) {
        console.error('Error en GET /api/fila_venta/:id/pagos:', error.message);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// 2. Eliminar venta o muestra con reversa de stock atómica
// (venta_pago se elimina solo, por el ON DELETE CASCADE)
// Petición: DELETE /api/fila_venta/:id_fila_venta
router.delete('/:id_fila_venta', async (req, res) => {
    const { id_fila_venta } = req.params;
    const { esMuestra, data } = req.body;

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        if (!esMuestra) {
            const {
                id_calzado,
                id_inventario,
                cantidad,
                talla,
                colores = '',
                taco = 0,
                plataforma = '',
                email_user,
                usuario_creacion
            } = data;

            // 1. Verificar si el calzado está activo antes de regresar stock al inventario
            const calzadoRes = await client.query(
                `SELECT activo FROM calzado WHERE id_calzado = $1 LIMIT 1`,
                [id_calzado]
            );

            // Verificamos si el calzado existe y si 'activo' es true
            const estaActivo = calzadoRes.rows.length > 0 && calzadoRes.rows[0].activo === true;

            if (estaActivo) {
                // A. Buscar o crear la fila_inventario
                let filaInvRes = await client.query(
                    `SELECT id_fila_inventario 
                     FROM fila_inventario 
                     WHERE id_calzado = $1 AND id_inventario = $2 
                     LIMIT 1`,
                    [id_calzado, id_inventario]
                );

                let id_fila_inventario;

                if (filaInvRes.rows.length === 0) {
                    const nuevaFilaRes = await client.query(
                        `INSERT INTO fila_inventario 
                        (id_calzado, id_inventario, cantidad, email_user, usuario_creacion)
                       VALUES ($1, $2, $3, $4, $5)
                       RETURNING id_fila_inventario`,
                        [id_calzado, id_inventario, cantidad, email_user, usuario_creacion]
                    );
                    id_fila_inventario = nuevaFilaRes.rows[0].id_fila_inventario;
                } else {
                    id_fila_inventario = filaInvRes.rows[0].id_fila_inventario;
                    await client.query(
                        `UPDATE fila_inventario 
                       SET cantidad = cantidad + $1 
                       WHERE id_fila_inventario = $2`,
                        [cantidad, id_fila_inventario]
                    );
                }

                // B. Buscar o crear la subfila_inventario (variante)
                const subfilaRes = await client.query(
                    `SELECT id_subfila_inventario 
                     FROM subfila_inventario 
                     WHERE id_fila_inventario = $1 
                       AND talla = $2 
                       AND colores = $3 
                       AND taco = $4 
                       AND plataforma = $5 
                     LIMIT 1`,
                    [id_fila_inventario, talla, colores, taco, plataforma]
                );

                if (subfilaRes.rows.length > 0) {
                    await client.query(
                        `UPDATE subfila_inventario 
                       SET cantidad = cantidad + $1 
                       WHERE id_subfila_inventario = $2`,
                        [cantidad, subfilaRes.rows[0].id_subfila_inventario]
                    );
                } else {
                    await client.query(
                        `INSERT INTO subfila_inventario 
                        (id_fila_inventario, talla, colores, taco, plataforma, cantidad, email_user, usuario_creacion)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                        [
                            id_fila_inventario,
                            talla,
                            colores,
                            taco,
                            plataforma,
                            cantidad,
                            email_user,
                            usuario_creacion
                        ]
                    );
                }
            }
        }

        // C. Eliminar fila_venta y venta principal
        await client.query(
            `DELETE FROM fila_venta WHERE id_fila_venta = $1`,
            [id_fila_venta]
        );

        if (data.id_venta) {
            await client.query(
                `DELETE FROM venta WHERE id_venta = $1`,
                [data.id_venta]
            );
        }

        await client.query('COMMIT');
        
        const mensajeRespuesta = esMuestra 
            ? 'Muestra eliminada.' 
            : (data && data.id_calzado) 
                ? 'Venta eliminada.' 
                : 'Venta eliminada y stock restaurado.'; // O ajusta el mensaje según prefieras
                
        res.json({ message: mensajeRespuesta });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error en DELETE /api/fila_venta:', error.message);
        res.status(500).json({ error: 'Error al procesar la eliminación' });
    } finally {
        client.release();
    }
});

// 3. Crear venta / muestra (Inserta en venta, fila_venta y descuenta stock)
// Petición: POST /api/fila_venta
router.post('/', async (req, res) => {
    const {
        id_inventario,
        id_calzado,
        id_dueno_muestra,
        descripcion_muestra,
        talla,
        taco = 0,
        colores = "0",
        plataforma = "0",
        cantidad,
        precio_venta_total,
        metodo_pago,
        lugar_venta,
        id_tienda,
        fecha_venta,
        usuario_creacion,
        email_user,
        muestra = false,
        pagos // [{ metodo_pago, monto }] (opcional para apps antiguas)
    } = req.body;

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const fechaFinalVenta = (fecha_venta && fecha_venta.trim() !== '') ? fecha_venta : new Date();
        const filasPago = resolverPagos(pagos, metodo_pago, precio_venta_total);

        // A. Insertar en tabla `venta`
        const ventaRes = await client.query(
            `INSERT INTO venta (
                id_calzado,
                cantidad,
                colores,
                fecha_venta,
                lugar_venta,
                metodo_pago,
                plataforma,
                precio_venta_total,
                taco,
                talla,
                usuario_creacion
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) 
            RETURNING id_venta`,
            [
                id_calzado,
                cantidad,
                colores,
                fechaFinalVenta,
                lugar_venta,
                metodo_pago,
                plataforma,
                precio_venta_total,
                taco,
                talla,
                usuario_creacion
            ]
        );

        const id_venta = ventaRes.rows[0].id_venta;

        // B. Insertar en tabla `fila_venta`
        const columnsFila = [
            'id_venta',
            'id_inventario',
            'id_dueno_muestra',
            'id_calzado',
            'cantidad',
            'talla',
            'colores',
            'taco',
            'plataforma',
            'precio_venta_total',
            'metodo_pago',
            'lugar_venta',
            'id_tienda',
            'usuario_creacion',
            'email_user',
            'fecha_venta'
        ];

        const valuesFila = [
            id_venta,
            id_inventario,
            id_dueno_muestra,
            id_calzado,
            cantidad,
            talla,
            colores,
            taco,
            plataforma,
            precio_venta_total,
            metodo_pago,
            lugar_venta,
            id_tienda || null,
            usuario_creacion,
            email_user,
            fechaFinalVenta
        ];

        if (descripcion_muestra !== null && descripcion_muestra !== undefined) {
            columnsFila.push('descripcion_muestra');
            valuesFila.push(descripcion_muestra);
        }

        const placeholdersFila = valuesFila.map((_, index) => `$${index + 1}`).join(', ');

        const filaVentaRes = await client.query(
            `INSERT INTO fila_venta (${columnsFila.join(', ')})
             VALUES (${placeholdersFila})
             RETURNING *`,
            valuesFila
        );

        // B.2 Guardar el desglose por método de pago (misma transacción)
        await insertarPagos(client, {
            idFilaVenta: filaVentaRes.rows[0].id_fila_venta,
            idVenta: id_venta,
            filas: filasPago
        });

        // C. Si NO es muestra, descontar stock de `subfila_inventario`
        if (!muestra) {
            const subfilaRes = await client.query(
                `UPDATE subfila_inventario
                 SET cantidad = cantidad - $1
                 WHERE id_fila_inventario IN (
                     SELECT id_fila_inventario 
                     FROM fila_inventario 
                     WHERE id_calzado = $2 AND id_inventario = $3
                 )
                 AND talla = $4
                 AND colores = $5
                 AND taco = $6
                 AND plataforma = $7
                 RETURNING id_subfila_inventario`,
                [cantidad, id_calzado, id_inventario, talla, colores, taco, plataforma]
            );

            if (subfilaRes.rows.length === 0) {
                throw new Error('No se encontró el stock de la variante seleccionada para descontar.');
            }
        }

        await client.query('COMMIT');
        res.status(201).json({
            message: muestra ? 'Muestra registrada con éxito.' : 'Venta registrada y stock actualizado.',
            fila_venta: filaVentaRes.rows[0]
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error en POST /api/fila_venta:', error.message);
        res.status(error.status || 500).json({ error: error.message || 'Error interno del servidor' });
    } finally {
        client.release();
    }
});
// 4. Editar una venta/muestra existente con reajuste atómico de stock
// Petición: PUT /api/fila_venta/:id_fila_venta
router.put('/:id_fila_venta', async (req, res) => {
    const { id_fila_venta } = req.params;
    const {
        id_inventario,
        id_calzado,
        talla,
        colores = '',
        taco = 0,
        plataforma = '',
        cantidad,
        precio_venta_total,
        metodo_pago,
        lugar_venta,
        id_tienda = null,
        fecha_venta,
        usuario_creacion,
        email_user,
        pagos // [{ metodo_pago, monto }] (opcional para apps antiguas)
    } = req.body;

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // A. Obtener datos actuales de la venta a editar
        const fvQuery = await client.query(
            `SELECT * FROM fila_venta WHERE id_fila_venta = $1 FOR UPDATE`,
            [id_fila_venta]
        );

        if (fvQuery.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Registro de venta no encontrado.' });
        }

        const ventaAntigua = fvQuery.rows[0];
        const esMuestra = ventaAntigua.id_dueno_muestra !== null;

        if (!esMuestra) {
            // B. Revertir/Restaurar el stock de la variante antigua
            let filaInvRes = await client.query(
                `SELECT id_fila_inventario 
                 FROM fila_inventario 
                 WHERE id_calzado = $1 AND id_inventario = $2 
                 LIMIT 1`,
                [ventaAntigua.id_calzado, ventaAntigua.id_inventario]
            );

            let id_fila_inventario;

            if (filaInvRes.rows.length === 0) {
                const nuevaFilaRes = await client.query(
                    `INSERT INTO fila_inventario 
                       (id_calzado, id_inventario, cantidad, email_user, usuario_creacion)
                     VALUES ($1, $2, $3, $4, $5)
                     RETURNING id_fila_inventario`,
                    [ventaAntigua.id_calzado, ventaAntigua.id_inventario, ventaAntigua.cantidad, email_user, usuario_creacion]
                );
                id_fila_inventario = nuevaFilaRes.rows[0].id_fila_inventario;
            } else {
                id_fila_inventario = filaInvRes.rows[0].id_fila_inventario;
                await client.query(
                    `UPDATE fila_inventario 
                     SET cantidad = cantidad + $1 
                     WHERE id_fila_inventario = $2`,
                    [ventaAntigua.cantidad, id_fila_inventario]
                );
            }

            const subfilaRes = await client.query(
                `SELECT id_subfila_inventario 
                 FROM subfila_inventario 
                 WHERE id_fila_inventario = $1 
                   AND talla = $2 
                   AND colores = $3 
                   AND taco = $4 
                   AND plataforma = $5 
                 LIMIT 1`,
                [id_fila_inventario, ventaAntigua.talla, ventaAntigua.colores, ventaAntigua.taco, ventaAntigua.plataforma]
            );

            if (subfilaRes.rows.length > 0) {
                await client.query(
                    `UPDATE subfila_inventario 
                     SET cantidad = cantidad + $1 
                     WHERE id_subfila_inventario = $2`,
                    [ventaAntigua.cantidad, subfilaRes.rows[0].id_subfila_inventario]
                );
            } else {
                await client.query(
                    `INSERT INTO subfila_inventario 
                       (id_fila_inventario, talla, colores, taco, plataforma, cantidad, email_user, usuario_creacion)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [
                        id_fila_inventario,
                        ventaAntigua.talla,
                        ventaAntigua.colores,
                        ventaAntigua.taco,
                        ventaAntigua.plataforma,
                        ventaAntigua.cantidad,
                        email_user,
                        usuario_creacion
                    ]
                );
            }

            // C. Descontar el nuevo stock correspondiente a los datos actualizados
            const subfilaNuevaRes = await client.query(
                `UPDATE subfila_inventario
                 SET cantidad = cantidad - $1
                 WHERE id_fila_inventario IN (
                     SELECT id_fila_inventario 
                     FROM fila_inventario 
                     WHERE id_calzado = $2 AND id_inventario = $3
                 )
                 AND talla = $4
                 AND colores = $5
                 AND taco = $6
                 AND plataforma = $7
                 AND cantidad >= $1
                 RETURNING id_subfila_inventario, id_fila_inventario`,
                [cantidad, id_calzado, id_inventario, talla, colores, taco, plataforma]
            );

            if (subfilaNuevaRes.rows.length === 0) {
                throw new Error('Stock insuficiente o variante no encontrada para los nuevos datos.');
            }

            const id_fila_inv_padre = subfilaNuevaRes.rows[0].id_fila_inventario;
            await client.query(
                `UPDATE fila_inventario 
                 SET cantidad = cantidad - $1 
                 WHERE id_fila_inventario = $2`,
                [cantidad, id_fila_inv_padre]
            );
        }

        // D. Actualizar `venta` (tabla principal)
        if (ventaAntigua.id_venta) {
            if (fecha_venta && fecha_venta.trim() !== '') {
                await client.query(
                    `UPDATE venta SET
                        id_calzado = $1,
                        cantidad = $2,
                        colores = $3,
                        lugar_venta = $4,
                        metodo_pago = $5,
                        plataforma = $6,
                        precio_venta_total = $7,
                        taco = $8,
                        talla = $9,
                        fecha_venta = $10
                    WHERE id_venta = $11`,
                    [
                        id_calzado, cantidad, colores, lugar_venta,
                        metodo_pago, plataforma, precio_venta_total, taco,
                        talla, fecha_venta, ventaAntigua.id_venta
                    ]
                );
            } else {
                await client.query(
                    `UPDATE venta SET
                        id_calzado = $1,
                        cantidad = $2,
                        colores = $3,
                        lugar_venta = $4,
                        metodo_pago = $5,
                        plataforma = $6,
                        precio_venta_total = $7,
                        taco = $8,
                        talla = $9
                    WHERE id_venta = $10`,
                    [
                        id_calzado, cantidad, colores, lugar_venta,
                        metodo_pago, plataforma, precio_venta_total, taco,
                        talla, ventaAntigua.id_venta
                    ]
                );
            }
        }

        // E. Actualizar `fila_venta` (Se maneja fecha_venta opcional)
        let filaVentaActualizada;
        if (fecha_venta && fecha_venta.trim() !== '') {
            filaVentaActualizada = await client.query(
                `UPDATE fila_venta SET
                    id_inventario = $1,
                    id_calzado = $2,
                    cantidad = $3,
                    talla = $4,
                    colores = $5,
                    taco = $6,
                    plataforma = $7,
                    precio_venta_total = $8,
                    metodo_pago = $9,
                    lugar_venta = $10,
                    id_tienda = $11,
                    email_user = $12,
                    fecha_venta = $13
                WHERE id_fila_venta = $14
                RETURNING *`,
                [
                    id_inventario, id_calzado, cantidad, talla, colores,
                    taco, plataforma, precio_venta_total, metodo_pago,
                    lugar_venta, id_tienda, email_user, fecha_venta, id_fila_venta
                ]
            );
        } else {
            filaVentaActualizada = await client.query(
                `UPDATE fila_venta SET
                    id_inventario = $1,
                    id_calzado = $2,
                    cantidad = $3,
                    talla = $4,
                    colores = $5,
                    taco = $6,
                    plataforma = $7,
                    precio_venta_total = $8,
                    metodo_pago = $9,
                    lugar_venta = $10,
                    id_tienda = $11,
                    email_user = $12
                WHERE id_fila_venta = $13
                RETURNING *`,
                [
                    id_inventario, id_calzado, cantidad, talla, colores,
                    taco, plataforma, precio_venta_total, metodo_pago,
                    lugar_venta, id_tienda, email_user, id_fila_venta
                ]
            );
        }

        // F. Actualizar el desglose (compara contra los datos anteriores)
        await actualizarPagos(client, {
            ventaAntigua,
            pagos,
            metodoPago: metodo_pago,
            total: precio_venta_total
        });

        await client.query('COMMIT');
        res.json({
            message: esMuestra ? 'Muestra actualizada con éxito.' : 'Venta actualizada y stock reajustado con éxito.',
            fila_venta: filaVentaActualizada.rows[0]
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error en PUT /api/fila_venta:', error.message);
        res.status(400).json({ error: error.message || 'Error al actualizar la venta' });
    } finally {
        client.release();
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// PEGAR EN: routes/fila_venta.js
// DÓNDE: justo ANTES de `module.exports = router;` (al final del archivo).
// No choca con las otras rutas (es POST con una ruta propia).
// ─────────────────────────────────────────────────────────────────────────────

// 5. Cambiar la fecha de VARIAS ventas a la vez (edición grupal de fecha)
// Petición: POST /api/fila_venta/cambiar-fecha-multiple
// Body: { id_inventario, ids: [12, 15, 18], fecha_venta: "2026-11-29T15:30:00.000Z" }
router.post('/cambiar-fecha-multiple', async (req, res) => {
    const { id_inventario, ids, fecha_venta } = req.body;

    if (!id_inventario) {
        return res.status(400).json({ error: 'El id_inventario es obligatorio.' });
    }
    if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'Debes enviar al menos una venta.' });
    }

    const idsNum = [...new Set(ids.map((x) => parseInt(x, 10)))].filter((n) => Number.isInteger(n));
    if (idsNum.length === 0) {
        return res.status(400).json({ error: 'Los ids enviados no son válidos.' });
    }

    const fecha = new Date(fecha_venta);
    if (!fecha_venta || isNaN(fecha.getTime())) {
        return res.status(400).json({ error: 'La fecha enviada no es válida.' });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // A. fila_venta (solo las del inventario indicado)
        const filasRes = await client.query(
            `UPDATE fila_venta
                SET fecha_venta = $1
              WHERE id_fila_venta = ANY($2::bigint[])
                AND id_inventario = $3
          RETURNING id_fila_venta, id_venta`,
            [fecha.toISOString(), idsNum, id_inventario]
        );

        if (filasRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'No se encontraron ventas para actualizar.' });
        }

        // B. venta (tabla principal) para mantener ambas fechas sincronizadas
        const idsVenta = filasRes.rows
            .map((r) => r.id_venta)
            .filter((v) => v !== null && v !== undefined);

        if (idsVenta.length > 0) {
            await client.query(
                `UPDATE venta
                    SET fecha_venta = $1
                  WHERE id_venta = ANY($2::bigint[])`,
                [fecha.toISOString(), idsVenta]
            );
        }

        await client.query('COMMIT');
        res.json({
            message: `Fecha actualizada en ${filasRes.rows.length} venta(s).`,
            actualizadas: filasRes.rows.length
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Error en POST /api/fila_venta/cambiar-fecha-multiple:', error.message);
        res.status(500).json({ error: 'Error al actualizar las fechas.' });
    } finally {
        client.release();
    }
});

module.exports = router;