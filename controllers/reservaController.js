// controllers/reservaController.js
const reservaModel = require('../models/reservaModel');
const vagaModel = require('../models/vagaModel');
const userModel = require('../models/userModel');
const pagamentoModel = require('../models/pagamentoModel');
const estacionamentoModel = require('../models/estacionamentoModel');
const paymentProcessingService = require('../services/estacionamentoPaymentProcessingService');
const { calcularValorReserva } = require('../utils/pricing');
const logger = require('../utils/logger');
const pool = require('../models/db');
const { AppError, NotFoundError, BadRequestError, AuthorizationError } = require('../utils/AppError');
const socketService = require('../services/socketService'); // Para emitir evento
const _config = require('../config');

const criarReserva = async (req, res, next) => {
    const usuario_id = req.user.id;
    // Validação feita na rota
    const { vaga_id, estacionamento_id, horario_inicio_reserva, duracao_minutos } = req.body;

    logger.info('Iniciando criação de reserva', {
        usuario_id,
        vaga_id,
        estacionamento_id,
        horario_inicio_reserva,
        duracao_minutos,
        body: req.body
    });

    const client = await pool.connect();

    try {
        // Inicia transação
        await client.query('BEGIN');

        logger.info('Verificando se já existe reserva ativa para o usuário no estacionamento', {
            usuario_id,
            estacionamento_id
        });

        const reservaExistente = await reservaModel.findActiveReservaByUsuarioAndEstacionamento(usuario_id, estacionamento_id, client);
        if (reservaExistente) {
            logger.warn('Tentativa de criar reserva duplicada', {
                usuario_id,
                estacionamento_id,
                reserva_existente_id: reservaExistente.id,
                status: reservaExistente.status
            });
            throw new AppError(`Já existe uma reserva ativa para este estacionamento.`, 409);
        }

        const inicio = new Date(horario_inicio_reserva);
        const fim = new Date(inicio.getTime() + parseInt(duracao_minutos) * 60000);

        logger.info('Datas da reserva', {
            inicio: inicio.toISOString(),
            fim: fim.toISOString(),
            agora: new Date().toISOString()
        });

        if (inicio <= new Date(Date.now() + 60000)) {
            const erro = "Início deve ser pelo menos 1 min no futuro.";
            logger.warn(erro, { inicio, agora: new Date() });
            throw new BadRequestError(erro);
        }

        // Verifica disponibilidade usando a função aprimorada do model
        logger.info('Verificando disponibilidade da vaga', { vaga_id, inicio, fim });
        const isAvailable = await reservaModel.isVagaAvailableForPeriod(vaga_id, inicio, fim, client);
        logger.info('Resultado da verificação de disponibilidade', { isAvailable });

        if (!isAvailable) {
            const erro = `Vaga ${vaga_id} não disponível no período.`;
            logger.warn(erro, { vaga_id, inicio, fim });
            throw new AppError(erro, 409);
        }

        logger.info('Buscando dados do usuário', { usuario_id });
        const usuario = await userModel.findUserById(usuario_id);
        if (!usuario?.placa_veiculo) {
            const erro = "Placa não encontrada para o usuário.";
            logger.error(erro, { usuario_id, usuario });
            throw new BadRequestError(erro);
        }

        const reservaData = {
            usuario_id,
            vaga_id,
            estacionamento_id,
            placa_veiculo: usuario.placa_veiculo,
            horario_inicio_reserva: inicio,
            horario_fim_reserva: fim,
            status: 'confirmada' // Reserva confirmada diretamente sem pagamento
        };

        logger.info('Dados da reserva a ser criada', { reservaData });

        // Cria a reserva no banco de dados
        const reserva = await reservaModel.createReserva(reservaData, client);

        if (!reserva || !reserva.id) {
            const erro = 'Falha ao criar reserva - Nenhum ID retornado';
            logger.error(erro, { reserva });
            throw new AppError(erro, 500);
        }

        const reservaId = reserva.id;
        logger.info('Reserva criada com sucesso', { reservaId, status: reserva.status });

        // Marca vaga como reservada usando a CONEXÃO DA TRANSAÇÃO
        logger.info('Tentando reservar a vaga', { vaga_id, reservaId });
        const reservouVaga = await vagaModel.reservarVaga(vaga_id, reservaId, client);

        if (!reservouVaga) {
            const erro = `Não foi possível reservar a vaga ${vaga_id} (ocupada/reservada?).`;
            logger.error(erro, { vaga_id, reservaId });
            throw new AppError(erro, 409);
        }

        logger.info('Vaga reservada com sucesso', { vaga_id, reservaId });

        // Commit da transação
        logger.info('Efetuando commit da transação');
        await client.query('COMMIT');
        logger.info('Transação confirmada com sucesso');

        // Emite evento de nova reserva via WebSocket
        logger.info('Enviando notificação WebSocket para o usuário', { usuario_id, reservaId });
        try {
            await socketService.notificarUsuario(usuario_id, 'reserva:criada', {
                reservaId,
                status: 'confirmada',
                message: 'Reserva criada com sucesso!'
            });
            logger.info('Notificação WebSocket enviada com sucesso', { usuario_id, reservaId });
        } catch (wsError) {
            logger.error('Erro ao enviar notificação WebSocket', {
                error: wsError.message,
                stack: wsError.stack,
                usuario_id,
                reservaId
            });
            // Não interrompe o fluxo em caso de falha no WebSocket
        }

        const resposta = {
            success: true,
            message: 'Reserva criada com sucesso!',
            data: {
                reservaId,
                status: 'confirmada'
            }
        };

        logger.info('Enviando resposta de sucesso para o cliente', {
            statusCode: 201,
            resposta
        });

        return res.status(201).json(resposta);
    } catch (error) {
        // Log detalhado do erro
        const errorContext = {
            error: {
                message: error.message,
                name: error.name,
                stack: error.stack
            },
            request: {
                method: req.method,
                url: req.originalUrl,
                params: req.params,
                query: req.query,
                body: req.body,
                user: req.user ? { id: req.user.id, email: req.user.email } : null
            },
            timestamp: new Date().toISOString()
        };

        // Log de erro completo
        logger.error('ERRO ao processar criação de reserva', errorContext);

        // Log amigável para o desenvolvedor
        console.error('\n=== ERRO NA CRIAÇÃO DE RESERVA ===');
        console.error(`Mensagem: ${error.message}`);
        console.error(`Tipo: ${error.name}`);
        console.error(`Usuário: ${req.user?.id || 'N/A'}`);
        console.error(`Endpoint: ${req.method} ${req.originalUrl}`);
        console.error('Stack:', error.stack.split('\n')[0]);
        console.error('===============================\n');

        // Rollback da transação em caso de erro
        try {
            if (client) {
                logger.info('Tentando fazer rollback da transação');
                await client.query('ROLLBACK');
                logger.info('Rollback realizado com sucesso');
            }
        } catch (rollbackError) {
            logger.error('ERRO durante rollback da transação', {
                error: rollbackError.message,
                stack: rollbackError.stack,
                originalError: error.message
            });
            // Não sobrescreve o erro original
        }

        // Encaminha o erro para o middleware de tratamento de erros
        next(error);
    } finally {
        // Libera o cliente de volta para o pool
        if (client) {
            try {
                client.release();
                logger.debug('Conexão com o banco de dados liberada');
            } catch (releaseError) {
                logger.error('Erro ao liberar conexão com o banco de dados', {
                    error: releaseError.message,
                    stack: releaseError.stack
                });
            }
        }
    }
};

/**
 * @swagger
 * /api/reservas/minhas:
 *   get:
 *     summary: Lista as reservas do usuário autenticado
 *     tags: [Reservas]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Número da página para paginação
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *           maximum: 50
 *         description: Número de itens por página (máx 50)
 *       - in: query
 *         name: orderBy
 *         schema:
 *           type: string
 *           enum: [data_reserva, data_inicio, data_fim, valor_total]
 *           default: data_reserva
 *         description: Campo para ordenação
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [ASC, DESC]
 *           default: DESC
 *         description: Direção da ordenação (ASC ou DESC)
 *     responses:
 *       200:
 *         description: Lista de reservas do usuário
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Reserva'
 *       401:
 *         $ref: '#/components/responses/NaoAutorizado'
 *       500:
 *         $ref: '#/components/responses/ErroServidor'
 */
const listarMinhasReservas = async (req, res, next) => {
    try {
        const {
            page = 1,
            limit = 10,
            orderBy = 'data_reserva',
            order = 'DESC'
        } = req.query;

        // Validação dos parâmetros
        const pageNumber = Math.max(1, parseInt(page, 10)) || 1;
        const limitNumber = Math.min(50, Math.max(1, parseInt(limit, 10))) || 10;
        const offset = (pageNumber - 1) * limitNumber;

        // Log dos parâmetros de busca
        logger.info('Buscando reservas para usuário', {
            userId: req.user.id,
            page: pageNumber,
            limit: limitNumber,
            offset,
            orderBy,
            order: order.toUpperCase()
        });

        // Busca as reservas com paginação
        let status = req.query.status; // Pode ser 'ativa', 'cancelada', 'concluida', etc.

        // Se não foi especificado um status, filtra para mostrar apenas ativas/confirmadas por padrão
        if (!status) {
            status = 'ativa,confirmada';
        }

        // Converte para array de status se for string com vírgulas
        const statusArray = typeof status === 'string'
            ? status.split(',').map(s => s.trim().toLowerCase())
            : [status];

        const reservas = await reservaModel.findReservasByUsuario(
            req.user.id,
            {
                limit: limitNumber,
                offset,
                orderBy,
                order: order.toUpperCase(),
                status: statusArray
            }
        );

        // Já filtrado na query, mas garantindo que está tudo certo
        const reservasFiltradas = Array.isArray(reservas) ? reservas : [];

        // Log detalhado das reservas encontradas
        logger.info('Reservas encontradas - Detalhado', {
            userId: req.user.id,
            count: reservas ? reservas.length : 0,
            reservas: reservas ? reservas.map(r => ({
                id: r.id,
                status: r.status,
                data_reserva: r.data_reserva,
                data_entrada_prevista: r.data_entrada_prevista,
                data_saida_prevista: r.data_saida_prevista,
                estacionamento_nome: r.estacionamento_nome,
                endereco_estacionamento: r.estacionamento_endereco,
                vaga_numero: r.vaga_numero,
                placa_veiculo: r.placa_veiculo,
                // Adicionando todos os campos retornados para depuração
                campos_retornados: Object.keys(r).join(', ')
            })) : []
        });

        // Log da estrutura completa da primeira reserva (se houver)
        if (reservas && reservas.length > 0) {
            logger.info('Estrutura completa da primeira reserva:', JSON.stringify(reservas[0], null, 2));
        }

        // Conta o total de reservas para a paginação
        const total = await reservaModel.countReservasByUsuario(req.user.id);
        const totalPages = Math.ceil(total / limitNumber);

        logger.info('Total de reservas encontradas', {
            userId: req.user.id,
            total,
            totalPages
        });

        res.json({
            data: reservasFiltradas,
            pagination: {
                total,
                totalPages,
                currentPage: pageNumber,
                hasNextPage: pageNumber < totalPages,
                hasPreviousPage: pageNumber > 1,
                limit: limitNumber
            }
        });
    } catch (error) {
        logger.error('Erro ao listar reservas do usuário:', {
            userId: req.user?.id,
            error: error.message,
            stack: error.stack
        });
        next(error);
    }
};

const cancelarMinhaReserva = async (req, res, next) => {
    const usuario_id = req.user.id; const { reservaId } = req.params; // Validado na rota
    const client = await pool.connect();
    try {
        // Inicia transação
        await client.query('BEGIN');
        const reserva = await reservaModel.findReservaById(reservaId, client); // Usa client
        if (!reserva) throw new NotFoundError("Reserva não encontrada.");
        if (reserva.usuario_id !== usuario_id) throw new AuthorizationError("Você não pode cancelar esta reserva.");

        // Permite cancelar reservas pendentes de pagamento, confirmadas ou ativas
        const statusCancelaveis = ['pendente', 'pendente_pagamento', 'confirmada', 'ativa'];
        if (!statusCancelaveis.includes(reserva.status)) {
            throw new BadRequestError(`Não é possível cancelar uma reserva ${reserva.status || 'com status inválido'}. Apenas reservas pendentes, confirmadas ou ativas podem ser canceladas.`);
        }

        // Atualiza status da reserva para cancelada e libera a vaga na mesma transação
        await reservaModel.atualizarStatus(reservaId, 'cancelada', client);

        // PIX manual: marcar pagamentos pendentes/aprovados como cancelados no banco.
        // Não há gateway externo para estornar — se já foi pago, o estorno é por
        // fora (admin contata o cliente). Marcamos para registro/auditoria.
        if (['pendente_pagamento', 'confirmada', 'ativa'].includes(reserva.status)) {
            try {
                const sqlCancelaPagamentos = `
                    UPDATE pagamentos
                    SET status = CASE
                            WHEN status IN ('aprovado', 'pago') THEN 'estorno_manual_pendente'
                            ELSE 'cancelado'
                        END,
                        updated_at = NOW()
                    WHERE reserva_id = $1
                      AND status IN ('pendente', 'aprovado', 'pago')
                    RETURNING id, status
                `;
                const { rows } = await client.query(sqlCancelaPagamentos, [reservaId]);
                if (rows.length > 0) {
                    logger.info('Pagamentos atualizados no cancelamento da reserva', {
                        reservaId,
                        pagamentos: rows,
                    });
                }
            } catch (pagamentoError) {
                logger.warn(`Erro ao atualizar pagamentos da reserva ${reservaId}:`, {
                    error: pagamentoError.message,
                });
                // Não interrompe o fluxo de cancelamento da reserva
            }
        }

        const sqlLiberaVaga = `
            UPDATE vagas
            SET status = 'livre',
                reserva_id_ativa = NULL
            WHERE id = $1 AND (reserva_id_ativa = $2 OR reserva_id_ativa IS NULL)`;
        const { rowCount } = await client.query(sqlLiberaVaga, [reserva.vaga_id, reservaId]);
        if (rowCount === 0) logger.warn(`[Cancelar Reserva] Vaga ${reserva.vaga_id} não estava marcada como reservada para ${reservaId}.`);

        // Commita a transação
        await client.query('COMMIT');

        // Emite atualização da vaga após commit
        const vagaLiberada = await vagaModel.findById(reserva.vaga_id, client);
        if(vagaLiberada) socketService.emitAtualizacaoVaga(reserva.estacionamento_id, vagaLiberada);

        logger.info(`Reserva ${reservaId} cancelada U:${usuario_id}`);
        res.json({ status: 'success', message: 'Reserva cancelada.' });
    } catch (error) {
        // Rollback da transação em caso de erro
        await client.query('ROLLBACK');
        next(error);
    } finally {
        client.release();
    }
};

// Obter detalhes de uma reserva específica pelo ID
const obterReservaPorId = async (req, res, next) => {
    const usuario_id = req.user.id;
    const { reservaId } = req.params; // Validado na rota

    const client = await pool.connect();
    try {
        // Buscar a reserva
        const reserva = await reservaModel.findReservaById(reservaId, client);

        // Verificar se a reserva existe
        if (!reserva) {
            throw new NotFoundError("Reserva não encontrada.");
        }

        // Verificar se a reserva pertence ao usuário logado
        if (reserva.usuario_id !== usuario_id) {
            throw new AuthorizationError("Você não tem permissão para acessar esta reserva.");
        }

        // Retornar os detalhes da reserva
        res.json(reserva);
    } catch (error) {
        next(error);
    } finally {
        client.release();
    }
};

// Estender a duração de uma reserva ativa
const estenderReserva = async (req, res, next) => {
    const usuario_id = req.user.id;
    const { reservaId } = req.params; // Validado na rota
    const { duracao_adicional_minutos } = req.body; // Validado na rota

    const client = await pool.connect();

    try {
        // Inicia transação
        await client.query('BEGIN');

        // Buscar a reserva
        const reserva = await reservaModel.findReservaById(reservaId, client);

        // Verificar se a reserva existe
        if (!reserva) {
            throw new NotFoundError("Reserva não encontrada.");
        }

        // Verificar se a reserva pertence ao usuário logado
        if (reserva.usuario_id !== usuario_id) {
            throw new AuthorizationError("Você não tem permissão para estender esta reserva.");
        }

        // Verificar se a reserva está em um estado que pode ser estendida
        if (reserva.status !== 'ativa' && reserva.status !== 'confirmada') {
            throw new BadRequestError(`Não é possível estender uma reserva ${reserva.status || 'com status inválido'}. Apenas reservas ativas ou confirmadas podem ser estendidas.`);
        }

        // Calcular o novo horário de término usando data_saida_prevista
        const horarioFimAtual = new Date(reserva.data_saida_prevista);
        if (isNaN(horarioFimAtual.getTime())) {
            throw new BadRequestError('Data de término da reserva inválida.');
        }
        const novoHorarioFim = new Date(horarioFimAtual.getTime() + duracao_adicional_minutos * 60000);

        // Conflito com outra reserva ativa da mesma vaga no período extra.
        // (Antes chamava reservaModel.isVagaAvailableForExtension, que não
        // existe: toda extensão dava erro 500.)
        if (await reservaModel.existeConflitoNoPeriodo(reserva.vaga_id, horarioFimAtual, novoHorarioFim, reservaId, client)) {
            throw new AppError("Não é possível estender a reserva. Conflito com outra reserva.", 409);
        }

        // Valor do tempo extra = preço do período total novo − preço do período atual
        // (respeita a regra de hora iniciada e o teto da diária).
        const { rows: estRows } = await client.query(
            'SELECT id, nome, cidade, preco_hora, preco_dia, valor_hora, valor_diaria FROM estacionamentos WHERE id = $1',
            [reserva.estacionamento_id]
        );
        const estacionamento = estRows[0];
        const entrada = new Date(reserva.data_entrada_prevista);
        let valorExtra;
        try {
            const totalNovo = calcularValorReserva({ entrada, saida: novoHorarioFim, estacionamento }).centavos;
            const totalAtual = calcularValorReserva({ entrada, saida: horarioFimAtual, estacionamento }).centavos;
            valorExtra = Math.max(0, totalNovo - totalAtual) / 100;
        } catch (e) {
            throw new BadRequestError(e.message);
        }

        // Dentro da hora já paga: estende direto, sem cobrança.
        if (valorExtra === 0) {
            await client.query(
                'UPDATE reservas SET data_saida_prevista = $1, updated_at = NOW() WHERE id = $2',
                [novoHorarioFim.toISOString(), reservaId]
            );
            await client.query('COMMIT');
            const reservaAtualizada = await reservaModel.findReservaById(reservaId, client);
            socketService.emitAtualizacaoReserva(reservaAtualizada);
            logger.info(`Reserva ${Number(reservaId)} estendida por ${Number(duracao_adicional_minutos)} min sem custo extra. U:${Number(usuario_id)}`);
            return res.json({ status: 'success', message: 'Reserva estendida sem custo adicional.', reserva: reservaAtualizada });
        }

        // Com custo: gera um PIX do valor extra. A extensão só vale quando o
        // admin confirmar esse pagamento (pixManualConfirmacaoController).
        const configPix = await estacionamentoModel.validarConfiguracaoPagamento(reserva.estacionamento_id);
        if (!configPix.valido) {
            throw new BadRequestError('Este estacionamento não está configurado para receber PIX.');
        }
        const qr = await paymentProcessingService.gerarQrCodePix({
            chavePix: configPix.config.chave_pix,
            nomeTitular: configPix.config.nome_titular,
            valor: valorExtra,
            descricao: `Extensao reserva ${reservaId}`,
            cidade: estacionamento.cidade || 'SAO PAULO',
            txid: `PARKNOWEXT${reservaId}${Date.now()}`,
        });
        const pagamentoId = await pagamentoModel.criarPagamento({
            reserva_id: reservaId,
            id_usuario: usuario_id,
            id_estacionamento: reserva.estacionamento_id,
            metodo: 'pix',
            valor: valorExtra,
            status: 'pendente',
        }, {
            ...qr,
            tipo: 'extensao',
            nova_data_saida: novoHorarioFim.toISOString(),
            minutos_adicionais: duracao_adicional_minutos,
        }, client);

        await client.query('COMMIT');

        logger.info(`Extensão solicitada: reserva ${Number(reservaId)}, +${Number(duracao_adicional_minutos)} min, pagamento ${Number(pagamentoId)}. U:${Number(usuario_id)}`);
        res.status(202).json({
            status: 'pending_payment',
            message: 'Pague o PIX do tempo extra e envie o comprovante. A extensão vale após a confirmação.',
            extensao: { reserva_id: Number(reservaId), nova_data_saida: novoHorarioFim.toISOString(), valor: valorExtra },
            pagamento: { id: pagamentoId, valor: valorExtra, qr_code_text: qr.qr_code_text, qr_code_base64: qr.qr_code_base64 },
        });
    } catch (error) {
        // Rollback da transação em caso de erro
        await client.query('ROLLBACK');
        next(error);
    } finally {
        client.release();
    }
};

// Limpar histórico de reservas (deleta reservas com status finalizados)
const limparHistorico = async (req, res, next) => {
    const usuario_id = req.user.id;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Buscar reservas que podem ser deletadas
        const sqlBuscaReservas = `
            SELECT r.id, r.status, p.status as pagamento_status, p.id as pagamento_id
            FROM reservas r
            LEFT JOIN pagamentos p ON p.reserva_id = r.id
            WHERE r.usuario_id = $1
            AND r.status IN ('cancelada', 'concluida', 'expirada', 'nao_compareceu')
        `;
        
        const resultReservas = await client.query(sqlBuscaReservas, [usuario_id]);
        
        if (resultReservas.rows.length === 0) {
            await client.query('COMMIT');
            return res.json({
                status: 'success',
                message: 'Não há histórico para limpar.',
                deletedCount: 0
            });
        }

        // PIX manual: para reservas finalizadas, forçar pagamentos pendentes a 'cancelado'.
        // Sem consulta a gateway externo — tudo é interno.
        for (const reserva of resultReservas.rows) {
            if (reserva.pagamento_id && reserva.pagamento_status === 'pendente') {
                if (reserva.status === 'cancelada') {
                    await client.query(
                        `UPDATE pagamentos SET status = 'cancelado', updated_at = NOW() WHERE id = $1`,
                        [reserva.pagamento_id]
                    );
                } else {
                    logger.warn('Reserva com pagamento pendente — não será deletada:', {
                        reserva_id: reserva.id,
                    });
                }
            }
        }

        // Deleta apenas reservas finalizadas sem pagamentos pendentes
        const sql = `
            DELETE FROM reservas
            WHERE usuario_id = $1
            AND status IN ('cancelada', 'concluida', 'expirada', 'nao_compareceu')
            AND NOT EXISTS (
                SELECT 1 FROM pagamentos p
                WHERE p.reserva_id = reservas.id
                AND p.status = 'pendente'
            )
            RETURNING id
        `;

        const result = await client.query(sql, [usuario_id]);
        const deletedCount = result.rowCount;

        await client.query('COMMIT');

        logger.info(`Histórico limpo para usuário ${usuario_id}`, {
            userId: usuario_id,
            reservasDeletadas: deletedCount
        });

        res.json({
            status: 'success',
            message: `${deletedCount} reserva(s) removida(s) do histórico.`,
            deletedCount
        });
    } catch (error) {
        await client.query('ROLLBACK');
        logger.error('Erro ao limpar histórico de reservas:', {
            userId: usuario_id,
            error: error.message,
            stack: error.stack
        });
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Notifica que o usuário visualizou o QR Code PIX
 */
const notificarVisualizacaoPagamento = async (req, res, next) => {
    try {
        const reservaId = req.params.reservaId;
        const usuarioId = req.user.id;

        logger.info('Notificação de visualização do PIX', {
            reserva_id: reservaId,
            usuario_id: usuarioId
        });

        // Buscar a reserva
        const reserva = await reservaModel.findReservaById(reservaId);

        if (!reserva) {
            throw new NotFoundError('Reserva não encontrada');
        }

        // Verificar se a reserva pertence ao usuário
        if (reserva.usuario_id !== usuarioId) {
            throw new AuthorizationError('Você não tem permissão para acessar esta reserva');
        }

        // Aqui você pode adicionar lógica adicional, como:
        // - Registrar log de visualização
        // - Enviar evento para analytics
        // - Atualizar timestamp de última visualização

        res.json({
            success: true,
            message: 'Visualização registrada com sucesso',
            data: {
                reserva_id: reservaId,
                status: reserva.status,
                status_pagamento: reserva.status_pagamento
            }
        });

    } catch (error) {
        logger.error('Erro ao notificar visualização do pagamento:', {
            error: error.message,
            reservaId: req.params.reservaId
        });
        next(error);
    }
};

module.exports = {
    criarReserva,
    listarMinhasReservas,
    cancelarMinhaReserva,
    obterReservaPorId,
    estenderReserva,
    limparHistorico,
    notificarVisualizacaoPagamento
};
