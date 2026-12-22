const activitiescontroler = require('../lib/activitiescontroler');
const SimvaAsync = require('../lib/simvaAsync');
const usertools = require('../lib/usertools');
const xasujs = require('../lib/tracker');
const userClientsListManager = require('../lib/userClientsListManager');

/**
 * Filter out empty strings, null, and undefined values
 * @param {object} req - object containing the parameters of the request, including the query 
 * @returns {object} - object containing the cleaned query parameters
 */
const getCleanQuery = function(req) {
    return Object.fromEntries(
        Object.entries(req.query).filter(([key, value]) => 
            // $.ajax GET cache parameter is set to false, even if there are no 
            // parameters, req.parameters will have an object with the _ property
            key !== '_' && value !== '' && value != null
        )
    );
}

module.exports = function(auth, redirectToLogin, config){
    var express = require('express'),
    router = express.Router();
    const defaultLanguage=config.i18n.defaultLanguage;
    
    const logger = require('../../logger');
    const Simva = require('../lib/simva');
    const studycontroler = require('../lib/studycontroler');
    const groupcontroler = require('../lib/groupcontroler');
    const testscontroler = require('../lib/testscontroler');
    const axios = require('axios');
    

    /**
     * Number of participants whose LRS statements are fetched at the same time when no participant is selected
     */
    const LRS_STATEMENTS_CONCURRENCY = 4;

    /**
     * Collect every page of an LRS statements query into a single list of statements
     * @param {Function} fetchFirstPage - async function that fetches the first page of statements
     * @param {Function} fetchNextPage - async function that fetches the page of statements of a "more" url
     * @returns {Promise<Array>} - all the statements of the query
     */
    async function collectLrsStatements(fetchFirstPage, fetchNextPage) {
        const statements = [];
        let result = await fetchFirstPage();
        let previousFromCursor = null;
        while (result) {
            for (let i = 0; i < (result.statements || []).length; i++) {
                statements.push(result.statements[i]);
            }

            const more = result.more;
            logger.info(`Fetched ${statements.length} statements so far...`);
            logger.info(`More statements available: ${more}`);
            
            // Break if no more link
            if (!more) {
                break;
            }

            // Extract the 'from' cursor value to detect infinite loops (parameter order may vary)
            const fromMatch = more.match(/[?&]from=([^&]+)/);
            const currentFromCursor = fromMatch ? fromMatch[1] : null;
            
            // Break if the cursor hasn't advanced (infinite loop detection)
            if (currentFromCursor && currentFromCursor === previousFromCursor) {
                logger.warn(`Pagination cursor stopped advancing at: ${currentFromCursor}`);
                break;
            }

            previousFromCursor = currentFromCursor;
            result = await fetchNextPage(more);
        }

        return statements;
    }

    /**
     * Convert a list of statements into the ndjson content of a downloadable file
     * @param {Array} statements - statements to serialize, one per line
     * @returns {string} - the content of the file
     */
    function statementsToContent(statements) {
        return (statements || []).map((statement) => JSON.stringify(statement)).join('\n');
    }

    /**
     * Map a list of items running, at most, the given amount of workers at the same time
     * @param {Array} items - items to process
     * @param {number} limit - maximum amount of workers running at the same time
     * @param {Function} worker - async function that receives an item and its index
     * @returns {Promise<Array>} - the results of the worker, in the same order as the items
     */
    async function mapWithConcurrency(items, limit, worker) {
        const results = new Array(items.length);
        let nextIndex = 0;
        const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
            while (true) {
                const index = nextIndex++;
                if (index >= items.length) {
                    break;
                }
                results[index] = await worker(items[index], index);
            }
        });
        await Promise.all(workers);
        return results;
    }

    /**
     * Fetch the LRS statements of every participant of a session and join them into a single, unique and
     * chronologically ordered list, which is used when no participant is selected
     * @param {Array<string>} usernames - usernames of the participants of the session
     * @param {Function} fetchFirstPage - async function that receives a username and fetches the first page of its statements
     * @param {Function} fetchNextPage - async function that fetches the page of statements of a "more" url
     * @returns {Promise<Array>} - the statements of every participant, without duplicates
     */
    async function collectLrsStatementsForParticipants(usernames, fetchFirstPage, fetchNextPage) {
        logger.info(`Fetching the LRS statements of ${usernames.length} participants...`);
        // Statements of the participants are stored in a map, using their id as key, to skip the duplicated ones
        const statements = new Map();
        const participantsStatements = await mapWithConcurrency(usernames, LRS_STATEMENTS_CONCURRENCY, async (username) => {
            logger.info(`Fetching the LRS statements of the participant ${username}...`);
            return await collectLrsStatements(() => fetchFirstPage(username), fetchNextPage);
        });
        participantsStatements.forEach((participantStatements, i) => {
            participantStatements.forEach((statement, j) => {
                // The id is the identifier of a statement in the LRS, so it is used to skip the repeated ones.
                // Statements without id, which should never happen, are kept using a key that cannot be repeated
                statements.set(statement.id || `${usernames[i]}/${j}`, statement);
            });
        });
        const result = Array.from(statements.values()).sort((a, b) => {
            const dateDiff = new Date(a.timestamp || a.stored || 0).getTime() - new Date(b.timestamp || b.stored || 0).getTime();
            return dateDiff !== 0 ? dateDiff : String(a.id || '').localeCompare(String(b.id || ''));
        });
        logger.info(`Fetched ${result.length} unique statements of ${usernames.length} participants`);
        return result;
    }

    /**
     * Get the usernames of the participants that have been allocated to a session
     * @param {string | number} simletId - id of the SIMLET that has the session
     * @param {string | number} sessionId - id of the session to get the participants from
     * @param {number} currSessionId - id of the session of the user of the platform
     * @returns {Promise<Array<string>>} - usernames of the participants of the session
     */
    async function getSessionParticipantsUsernames(simletId, sessionId, currSessionId) {
        const participants = await SimvaAsync.getSessionParticipants(simletId, sessionId, currSessionId);
        const usernames = (participants || []).map((participant) => participant.username).filter((username) => !!username);
        logger.info(`Session ${sessionId} of SIMLET ${simletId} has ${usernames.length} participants`);
        return usernames;
    }
    
    
    router.get('/languages/', async (req, res, next) => {
        const displayNames = new Intl.DisplayNames([req.cookies.i18next], { type: 'language' });
        (await xasujs.trace(
            xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
            xasujs.getSimletType(),
            "/languages/",
            userClientsListManager.getJWT(req.session?.id)
        )).withContextLanguage(req.cookies.i18next).send();
        res.status(200).send({ 
            current : req.cookies.i18next, 
            default: defaultLanguage, 
            languages : config.i18n.languages.map(code => ({ name: displayNames.of(code), code })),
            flags: config.i18n.flags
        });
    });

    router.get('/languages/:lng', async (req, res, next) => {
        const lng = req.params["lng"];  // Get the new language from query parameters
        res.cookie('i18next', lng, { maxAge: 900000, httpOnly: true });  // Set the new language in a cookie
        res.status(200).send({ message : "Language updated" });
    });


    // --- TAGS ---

    // Get the all the existing tags
    router.get('/tags', auth, redirectToLogin, async (req, res, next) => {
        Simva.getTags(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Get the all the existing tags
    router.get('/simlets/tags', auth, redirectToLogin, async (req, res, next) => {
        Simva.getTagsForSimlets(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    router.get('/simlets/:simlet_id/tags', auth, redirectToLogin, async (req, res, next) => {
        Simva.getTagsForSimlet(req.params['simlet_id'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Add a new tag
    router.post('/tags', auth, redirectToLogin, async (req, res, next) => {
        Simva.createTag(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                    xasujs.getSimletType(),
                    `/tags/${req.body.tag_id}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Update the specified tag
    router.patch('/tags/:tagid', auth, redirectToLogin, async (req, res, next) => {
        const tagId = req.params['tagid'];
        Simva.updateTag(tagId, req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSimletType(),
                    `/tags/${tagId}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the specified tag
    router.delete('/tags/:tagid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteTag(req.params['tagid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED, 
                    xasujs.getSimletType(),
                    `/tags/${req.params['tagid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    
    // --- SIMLETS + SCHEDULERS ---

    // Get all the SIMLETs matching the query search parameters
    router.get('/studies', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimlets(getCleanQuery(req), req.session.id, async (error, result, cleanQuery) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED, 
                    xasujs.getSimletType(), 
                    "/simlets", 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                //await xasujs.flush();
                res.status(200).send(result);
            }
        });
    });

    // Get the amount of SIMLETs matching the query search parameters
    router.get('/studies/count', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletsCount(getCleanQuery(req), req.session.id, async (error, result, cleanQuery) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    // Add a new SIMLET
    router.post('/studies', auth, redirectToLogin, async (req, res, next) => {
        Simva.addSimlet(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                                    xasujs.getSimletType(), 
                                    xasujs.getSimletUrl(result.simlet_id), 
                                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Import a SIMLET
    router.post('/studies/import', auth, redirectToLogin, async (req, res, next) => {
        let newstudy = JSON.parse(atob(req.body.file));
        newstudy.simlet_name = req.body.simlet_name;
        let sessionid = req.session.id;
        try {
            let study = await studycontroler.importStudy(newstudy, sessionid);
            (await xasujs.trace(xasujs.tracker().ALL.VERBS.ADLVOCABULARYPROFILE_IMPORTED, 
                                    xasujs.getSimletType(), 
                                    xasujs.getSimletUrl(study.simlet_id), 
                                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
            res.status(200).send(study);
        } catch(error) {
            next(error);
        }
    });

    // Get the specified SIMLET
    router.get('/studies/:studyid', auth, redirectToLogin, async (req, res, next) => {
        let studyId = req.params['studyid'];
        let sessionid = req.session.id;
        try {
            let study = await SimvaAsync.getSimlet(studyId, sessionid);
            (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED, 
                                xasujs.getSimletType(), 
                                xasujs.getSimletUrl(study.simlet_id), 
                                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(study);
        } catch(error) {
            next(error);
        }
    });
    
    // Export the specified SIMLET
    router.get('/studies/:studyid/export', auth, redirectToLogin, async (req, res, next) => {
        let studyId = req.params['studyid'];
        let sessionid = req.session.id;
        try {
            let study = await studycontroler.exportStudy(studyId, true, sessionid);
            (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_SHARED, 
                                    xasujs.getSimletType(),
                                    xasujs.getSimletUrl(study.simlet_id || studyId),
                                    userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(study);
        } catch(error) {
            next(error);
        }
    });
    
    // Update the specified SIMLET
    router.patch('/studies/:studyid', auth, redirectToLogin, async (req, res, next) => {
        Simva.updateSimlet(req.params['studyid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                                        xasujs.getSimletType(), 
                                        xasujs.getSimletUrl(result.simlet_id), 
                                        userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the specified SIMLET
    router.delete('/studies/:studyid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteSimlet(req.params['studyid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED, 
                                        xasujs.getSimletType(), 
                                        xasujs.getSimletUrl(result.simlet_id), 
                                        userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });


    // Get all the scheduled SIMLETs matching the query search parameters
    router.get('/scheduler/studies', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSchedulerSimlets(getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED, 
                                    xasujs.getSimletType(), 
                                    `/scheduler`, 
                                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the amount of scheduled SIMLETs matching the query search parameters
    router.get('/scheduler/studies/count', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSchedulerSimletsCount(getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Get the specified SIMLET scheduler 
    router.get('/studies/:studyid/schedule', auth, redirectToLogin, async (req, res, next) => {
        const studyId = req.params['studyid'];
        Simva.getSimletScheduler(studyId, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED, 
                    xasujs.getSimletType(), 
                    `/scheduler/${studyId}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });


    // --- SHLINK ---

    // Generate shlink for the specified SIMLET
    router.post('/simlets/:simletid/shlink', auth, redirectToLogin, async (req, res, next) => {
        Simva.generateShlink(req.params['simletid'], req.body.customSlug, req.body.length, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                    xasujs.getSimletType(),
                    `${xasujs.getSimletUrl(result.simlet_id)}/shlink`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Get shlink of the specified SIMLET
    router.get('/simlets/:simletid/shlink', auth, redirectToLogin, async (req, res, next) => {
        Simva.getShLink(req.params['simletid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED, 
                    xasujs.getSimletType(), 
                    `${xasujs.getSimletUrl(req.params['simletid'])}/shlink`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // TODO: Remove?
    // Update shlink for the specified SIMLET
    router.patch('/simlets/:simletid/shlink', auth, redirectToLogin, async (req, res, next) => {
        Simva.updateShLink(req.params['simletid'], req.body.customSlug, req.body.length, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSimletType(), 
                    `${xasujs.getSimletUrl(req.params['simletid'])}/shlink`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete shlink for the specified SIMLET
    router.delete('/simlets/:simletid/shlink', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteShLink(req.params["simletid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED, 
                    xasujs.getSimletType(), 
                    `${xasujs.getSimletUrl(req.params['simletid'])}/shlink`, 
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send({ message : "Short Link deleted" });
            }
        });
    });
    
    
    // --- SESSIONS ---
    
    // Get all the sessions matching the query search parameters 
    router.get('/studies/:studyid/tests', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletSessions(req.params["studyid"], getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    // Get the amount of sessions matching the query search parameters
    router.get('/studies/:studyid/tests/count', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletSessionsCount(req.params["studyid"], getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    // Add a new session
    router.post('/studies/:studyid/tests', auth, redirectToLogin, async (req, res, next) => {
        Simva.addSession(req.params['studyid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Import a session
    router.post('/studies/:studyid/tests/import', auth, redirectToLogin, async (req, res, next) => {
        let newtest = JSON.parse(atob(req.body.file));
        newtest.session_name = req.body.session_name;
        let studyId = req.params['studyid'];
        let sessionid = req.session.id;
        try {
            let test = await testscontroler.importTest(studyId, newtest, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ADLVOCABULARYPROFILE_IMPORTED, 
                xasujs.getSessionType(), 
                `${xasujs.getSimletUrl(studyId)}/sessions`, 
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(req.body).send();
            res.status(200).send(test);
        } catch(error) {
            next(error);
        }
    });
    
    // Get the specified session
    router.get('/studies/:studyid/tests/:testid', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSesssion(req.params['studyid'], req.params['testid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSessionType(),
                    `${xasujs.getSessionUrl(studyId, testId)}`,
                    userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the complete info of the specified session
    router.get('/studies/:studyid/tests/:testid/complete', auth, redirectToLogin, async (req, res, next) => {
        let studyId = req.params['studyid'];
        let testId = req.params['testid'];
        let sessionid = req.session.id;
        try {
            let test = await testscontroler.getCompleteTest(studyId, testId, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getSessionType(),
                `${xasujs.getSessionUrl(studyId, testId)}/complete`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(test);
        } catch(error) {
            next(error);
        }
    });

    // Export the specified session
    router.get('/studies/:studyid/tests/:testid/export', auth, redirectToLogin, async (req, res, next) => {
        try {
            let test = await testscontroler.exportSession(req.params["studyid"], req.params["testid"], true, req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_SHARED, 
                xasujs.getSessionType(),
                `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(test);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Update the specified session
    router.patch('/studies/:studyid/tests/:testid', auth, redirectToLogin, async (req, res, next) => {
        Simva.updateSession(req.params["studyid"], req.params["testid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Delete the specified session
    router.delete('/studies/:studyid/tests/:testid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteSession(req.params["studyid"], req.params["testid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    
    // Change the specified session status
    router.post('/studies/:studyid/tests/:testid/activate', auth, redirectToLogin, async (req, res, next) => {
        Simva.activateSession(req.params["studyid"], req.params["testid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    

    // Add the specified tag to the specified session
    router.post('/simlets/:studyid/tests/:testid/tags/:tag', auth, redirectToLogin, async (req, res, next) => {
        Simva.addTagToSession(req.params["studyid"], req.params["testid"], req.params["tag"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the specified tag from the specified session
    router.delete('/simlets/:studyid/tests/:testid/tags/:tag', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteTagFromSession(req.params["studyid"], req.params["testid"], req.params["tag"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });


    // Set current user as tester for the specified session (allocate to session, create sandbox group if needed)
    router.post('/studies/:studyid/tests/:testid/set-tester', auth, redirectToLogin, async (req, res, next) => {
        const studyid = req.params['studyid'];
        const testid = req.params['testid'];
        Simva.setTesterForSession(studyid, testid, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}/tester`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Remove the current user as tester from the specified session (remove from group, delete group if sandbox)
    router.post('/studies/:studyid/tests/:testid/unset-tester', auth, redirectToLogin, async (req, res, next) => {
        const studyid = req.params['studyid'];
        const testid = req.params['testid'];
        Simva.unsetTesterForSession(studyid, testid, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}/tester`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send({ message: 'Tester removed' });
            }
        });
    });
    
    // Remove the current user as tester from the specified session and add it again
    router.post('/studies/:studyid/tests/:testid/reset-tester', auth, redirectToLogin, async (req, res, next) => {
        const studyid = req.params['studyid'];
        const testid = req.params['testid'];
        Simva.resetTesterForSession(studyid, testid, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED, 
                    xasujs.getSessionType(), 
                    `${xasujs.getSimletUrl(req.params['studyid'])}/sessions/${req.params['testid']}/tester`, 
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send({ message: 'Tester reset' });
            }
        });
    });
    

    // Get the LRS data of the specified session
    router.get('/simlets/:simletid/sessions/:sessionid/lrs/statements', auth, redirectToLogin, async (req, res, next) => {
        try {
            const actorName = req.query["actorName"];
            const fetchFirstPage = (username) => SimvaAsync.getSessionLRSData(req.params["simletid"], req.params["sessionid"], username, req.session.id);
            const fetchNextPage = (more) => SimvaAsync.getSessionMoreLRSData(req.params["simletid"], req.params["sessionid"], more, req.session.id);
            let statements;
            if (actorName) {
                statements = await collectLrsStatements(() => fetchFirstPage(actorName), fetchNextPage);
            } else {
                // No participant selected: the statements of every participant of the session are joined
                const usernames = await getSessionParticipantsUsernames(req.params["simletid"], req.params["sessionid"], req.session.id);
                statements = await collectLrsStatementsForParticipants(usernames, fetchFirstPage, fetchNextPage);
            }
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getSessionType(),
                `/simlets/${req.params["simletid"]}/sessions/${req.params["sessionid"]}/lrs/statements`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send({ data: statementsToContent(statements) });
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Get the LRS data for the test users of the specified session
    router.get('/simlets/:simletid/sessions/:sessionid/lrs_test_statements', auth, redirectToLogin, async (req, res, next) => {
        try {
            const statements = await collectLrsStatements(
                () => SimvaAsync.getSessionTestLRSData(req.params["simletid"], req.params["sessionid"], req.session.id),
                (more) => SimvaAsync.getSessionMoreTestLRSData(req.params["simletid"], req.params["sessionid"], more, req.session.id)
            );
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getSessionType(),
                `/simlets/${req.params["simletid"]}/sessions/${req.params["sessionid"]}/lrs_test_statements`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send({ data: statementsToContent(statements) });
        } catch(error) {
            next(error.response?.data || error);
        }
    });
    

    // --- ACTIVITIES ---

    // Get all the activities in the specified session of the specified SIMLET
    router.get('/studies/:studyid/tests/:testid/activities', auth, redirectToLogin, async (req, res, next) => {
        try {
            const activities = await SimvaAsync.getSessionActivities(req.params["studyid"], req.params["testid"], req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/activities`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(activities);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Get all the existing activity types
    router.get('/activitytypes', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityTypes(req.session.id, async (error, result) => {
            if (error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Add a new activity to the specified session of the specified SIMLET
    router.post('/studies/:studyid/tests/:testid/activities', auth, redirectToLogin, async (req, res, next) => {
        try {
            let activity = await SimvaAsync.addActivityToSession(req.params["studyid"], req.params["testid"], req, req.body, req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                xasujs.getActivityType(),
                `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/activities`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();
            res.status(200).send(activity);
        } catch(error) {
            next(error.response?.data || error);
        }
    });
    
    // Import an activity to the specified session of the specified SIMLET
    router.post('/studies/:studyid/tests/:testid/activities/import', auth, redirectToLogin, async (req, res, next) => {
        let newactivity = JSON.parse(atob(req.body.file));
        newactivity.activity_name = req.body.activity_name;
        let studyId = req.params['studyid'];
        let testId = req.params['testid'];
        let sessionid = req.session.id;
        try {
            let activity = await activitiescontroler.importActivity(studyId, testId, newactivity, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ADLVOCABULARYPROFILE_IMPORTED,
                xasujs.getActivityType(),
                `/simlets/${studyId}/sessions/${testId}/activities`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(req.body).send();
            res.status(200).send(activity);
        } catch(error) {
            next(error);
        }
    });

    // Get the specified activity
    router.get('/activities/:activityid', auth, redirectToLogin, async (req, res, next) => {
        try {
            let activity = await SimvaAsync.getActivity(req.params["activityid"], req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getActivityType(),
                xasujs.getStandaloneActivityUrl(req.params["activityid"]),
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(activity);
        } catch(error) {
            next(error.response?.data || error);
        }
    });
    
    // Export the specified activity
    router.get('/activities/:activityid/export', auth, redirectToLogin, async (req, res, next) => {
        try {
            let result = await SimvaAsync.exportActivity(req.params["activityid"], req.query.complete === 'true', req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_SHARED,
                xasujs.getActivityType(),
                `/simlets/${req.params["activityid"]}`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(result);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Export a specific activity within a study and test
    router.get('/studies/:studyid/tests/:testid/activities/:activityid/export', auth, redirectToLogin, async (req, res, next) => {
        let complete = req.query.complete === 'true';
        let studyId = req.params['studyid'];
        let testId = req.params['testid'];
        let activityId = req.params['activityid'];
        let sessionid = req.session.id;
        try {
            let activity = await activitiescontroler.exportCompleteActivity(studyId, testId, activityId, complete, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_SHARED,
                xasujs.getActivityType(),
                `/simlets/${studyId}/sessions/${testId}/activities/${activityId}`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(activity);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Update the specified activity
    router.patch('/studies/:studyid/tests/:testid/activities/:activityid', auth, redirectToLogin, async (req, res, next) => {
        try {
            let activity = await SimvaAsync.updateActivity(req.params["studyid"], req.params["testid"], req.params["activityid"], req, req.body, req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                xasujs.getActivityType(),
                `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/activities/${req.params["activityid"]}`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();
            res.status(200).send(activity);
        } catch(error) {
            next(error.response?.data || error);
        };
    });

    // Delete the specified activity
    router.delete('/studies/:studyid/tests/:testid/activities/:activityid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteActivity(req.params["studyid"], req.params["testid"], req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getActivityType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    // Get Xasu tracker config of the specified activity
    router.get('/activities/:activityid/tracker_config', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityXasuConfig(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}/tracker_config`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // TODO: Document / remove?
    router.post('/activities/:activityid/test', auth, redirectToLogin, async (req, res, next) => {
        Simva.setActivityTest(req.params["activityid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}/test`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the target of the specified activity
    router.get('/activities/:activityid/target', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityTarget(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}/target`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Initiate the OAuth2 Device Authorization Grant flow for a gameplay activity
    // Proxies to the simva backend /simlets/:simletid/scheduler/device endpoint
    router.post('/simlets/:simletid/scheduler/device', auth, redirectToLogin, async (req, res, next) => {
        const login_hint = req.query.login_hint;
        try {
            const response = await axios.post(
                `${config.api.url}/auth2/${req.params.simletid}/device`,
                null,
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
                }
            );
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                xasujs.getSimletType(),
                `/simlets/${req.params.simletid}/scheduler/device`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();
            res.status(200).send(response.data);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Poll for an access token in the device flow
    // Proxies to the simva backend /simlets/:simletid/scheduler/auth2/token endpoint
    router.post('/simlets/:simletid/scheduler/auth2/token', auth, redirectToLogin, async (req, res, next) => {
        try {
            const response = await axios.post(
                `${config.api.url}/auth2/${req.params.simletid}/token`,
                req.body,
                { headers: { 'Content-Type': 'application/json' } }
            );
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                xasujs.getSimletType(),
                `/simlets/${req.params.simletid}/scheduler/auth2/token`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();
            res.status(200).send(response.data);
        } catch(error) {
            const status = error.response ? error.response.status : 500;
            const data = error.response ? error.response.data : error;
            // The backend relays Keycloak errors (authorization_pending, etc.) as-is
            res.status(status).send(data);
        }
    });

    // Get all the available surveys
    router.get('/limesurvey/surveys', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSurveyList(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/limesurvey/surveys`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the languages of the specified survey
    router.get('/limesurvey/surveys/:surveyid/languages', auth, redirectToLogin, async (req, res, next) => {
        try {
            let result = await SimvaAsync.getSurveyLanguages(req.params["surveyid"], req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getSimletType(),
                `/limesurvey/surveys/${req.params["surveyid"]}/languages`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(result);
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Set the owner of a survey
    router.patch('/limesurvey/surveys/:surveyid/owner', auth, redirectToLogin, async (req, res, next) => {
        const surveyId = req.params["surveyid"];
        try {
            let result = await SimvaAsync.setSurveyOwner(surveyId, req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                xasujs.getSimletType(),
                `/limesurvey/surveys/${surveyId}/owner`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();
            // The backend answers this PATCH with 204 No Content, so send a JSON
            // body here: the frontend requests dataType 'json' and jQuery fails
            // with a parser error when the response body is empty.
            res.status(200).send(result || { message: 'Survey owner updated' });
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Check if the specified activity can be opened
    router.get('/activities/:activityid/openable', auth, redirectToLogin, async (req, res, next) => {
        Simva.isActivityOpenable(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Remove?
    // Open the specified activity
    router.get('/activities/:activityid/open', auth, redirectToLogin, async (req, res, next) => {
        try {
            let result = await SimvaAsync.openActivity(req.params["activityid"], req.session.id);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getActivityType(),
                `${xasujs.getStandaloneActivityUrl(req.params["activityid"])}/open`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(result);
        } catch(error) {
            next(error.response?.data || error);
        }
    });
    
    // Get the initialized data of all participants of the specified activity 
    router.get('/activities/:activityid/initialized', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityInitialized(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `${xasujs.getStandaloneActivityUrl(req.params["activityid"])}/initialized`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Remove?
    // Set the initialized status of the specified participant of the specified activity 
    router.post('/activities/:activityid/initialized', auth, redirectToLogin, async (req, res, next) => {
        Simva.setActivityInitialized(req.params["activityid"], req.query.user, req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.INITIALIZED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).withContextExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Get the progress data of all participants of the specified activity 
    router.get('/activities/:activityid/progress', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityProgress(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}/progressed`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Remove?
    // Set the progress status of the specified participant of the specified activity 
    router.post('/activities/:activityid/progress', auth, redirectToLogin, async (req, res, next) => {
        Simva.setActivityProgress(req.params["activityid"], req.query.user, req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.PROGRESSED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).withContextExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the completion data of all participants of the specified activity 
    router.get('/activities/:activityid/completion', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityCompletion(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}/completion`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Set the completion status of the specified participant of the specified activity 
    router.post('/activities/:activityid/completion', auth, redirectToLogin, async (req, res, next) => {
        Simva.setActivityCompletion(req.params["activityid"], req.query.user, req.body.status, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.COMPLETED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).withContextExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Set the completion status for all the participants of the specified activity 
    router.post('/activities/:activityid/completion/multi', auth, redirectToLogin, async (req, res, next) => {
        Simva.setMultiActivityCompletion(req.params["activityid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.COMPLETED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).withContextExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the hasResult data of all participants of the specified activity 
    router.get('/activities/:activityid/hasresult', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityHasResult(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Get the result data of of the specified activity 
    router.get('/activities/:activityid/result', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivityResult(req.params["activityid"], req.query.users, req.query.type,  req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // TODO: Document / remove?
    router.get('/activities/:activityid/suspension', auth, redirectToLogin, async (req, res, next) => {
        Simva.getActivitySuspension(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Set the specified activity status for the specified participant 
    router.post('/activities/:activityid/suspension', auth, redirectToLogin, async (req, res, next) => {
        Simva.setActivitySuspension(req.params["activityid"], req.body.user, req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.SUSPENDED,
                    xasujs.getActivityType(),
                    `/activities/${req.params["activityid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).withContextExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the LRS data for the specified activity
    router.get('/activities/:activityid/lrs/statements', auth, redirectToLogin, async (req, res, next) => {
        try {
            const actorName = req.query["actorName"];
            const simletId = req.query["simletId"];
            const sessionId = req.query["sessionId"];
            const fetchFirstPage = (username) => SimvaAsync.getActivityLRSData(req.params["activityid"], username, req.session.id);
            const fetchNextPage = (more) => SimvaAsync.getActivityMoreLRSData(req.params["activityid"], more, req.session.id);
            let statements;
            if (actorName) {
                statements = await collectLrsStatements(() => fetchFirstPage(actorName), fetchNextPage);
            } else if (simletId && sessionId) {
                // No participant selected: the statements of every participant of the session of the activity are joined
                const usernames = await getSessionParticipantsUsernames(simletId, sessionId, req.session.id);
                statements = await collectLrsStatementsForParticipants(usernames, fetchFirstPage, fetchNextPage);
            } else {
                logger.warn(`The SIMLET and the session of the activity ${req.params["activityid"]} are unknown, fetching the statements of every actor`);
                statements = await collectLrsStatements(() => fetchFirstPage(undefined), fetchNextPage);
            }
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getActivityType(),
                `/activities/${req.params["activityid"]}/lrs/statements`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send({ data: statementsToContent(statements) });
        } catch(error) {
            next(error.response?.data || error);
        }
    });

    // Get the LRS data for the test users of the specified activity
    router.get('/activities/:activityid/lrs_test_statements', auth, redirectToLogin, async (req, res, next) => {
        try {
            const statements = await collectLrsStatements(
                () => SimvaAsync.getActivityTestLRSData(req.params["activityid"], req.session.id),
                (more) => SimvaAsync.getActivityMoreTestLRSData(req.params["activityid"], more, req.session.id)
            );
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getActivityType(),
                `/activities/${req.params["activityid"]}/lrs_test_statements`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send({ data: statementsToContent(statements) });
        } catch(error) {
            next(error.response?.data || error);
        }
    });


    // --- GROUPS ---

    // Get all groups in the specified SIMLET matching the query search parameters
    router.get('/simlets/:simlet_id/groups', auth, redirectToLogin, async (req, res, next) => {
        if(req.query.use_new_generation) {
            Simva.getSimletGroupsWithVersion(req.query.use_new_generation === 'true', req.params["simlet_id"], getCleanQuery(req), req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                        xasujs.getGroupType(),
                        `/simlets/${req.params["simlet_id"]}/groups`,
                        userClientsListManager.getJWT(req.session.id)
                    )).withResultExtensions(getCleanQuery(req)).send();
                    res.status(200).send(result);
                }
            });
        } else {
            Simva.getSimletGroups(req.params["simlet_id"], getCleanQuery(req), req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                        xasujs.getGroupType(),
                        `/simlets/${req.params["simlet_id"]}/groups`,
                        userClientsListManager.getJWT(req.session.id)
                    )).withResultExtensions(getCleanQuery(req)).send();
                    res.status(200).send(result);
                }
            });
        }
    });

    // Get the amount of groups in the specified SIMLET matching the query search parameters
    router.get('/simlets/:simlet_id/groups/count', auth, redirectToLogin, async (req, res, next) => {
        if(req.query.use_new_generation) {
            Simva.getSimletGroupsWithVersionCount(req.query.use_new_generation === 'true', req.params["simlet_id"], getCleanQuery(req), req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    res.status(200).send(result);
                }
            });
        } else {
            Simva.getSimletGroupsCount(req.params["simlet_id"], getCleanQuery(req), req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    res.status(200).send(result);
                }
            });
        }
    });

    // Add a new group to the specified SIMLET
    router.post('/simlets/:simlet_id/groups', auth, redirectToLogin, async (req, res, next) => {
        Simva.addGroup(req.params['simlet_id'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params["simlet_id"]}/groups`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Document / remove?
    router.post('/studies/:studyid/groups/:groupid', auth, redirectToLogin, async (req, res, next) => {
        Simva.addStudyGroup(req.params["studyid"], req.params["groupid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params["studyid"]}/groups/${req.params["groupid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Import a group to the specified SIMLET
    router.post('/simlets/:simlet_id/groups/import', auth, redirectToLogin, async (req, res, next) => {
        let newgroup = JSON.parse(atob(req.body.file));
        newgroup.group_name = req.body.group_name;
        let simlet_id = req.params['simlet_id'];
        let sessionid = req.session.id;
        try {
            let group = await groupcontroler.importGroup(simlet_id, newgroup, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ADLVOCABULARYPROFILE_IMPORTED,
                xasujs.getGroupType(),
                `/simlets/${simlet_id}/groups`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(req.body).send();
            res.status(200).send(group);
        } catch(error) {
            next(error);
        }
    });
    
    // Get the specified group from the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid', auth, redirectToLogin, async (req, res, next) => {
        let simlet_id = req.params['simlet_id'];
        let groupid = req.params['groupid'];
        let sessionid = req.session.id;
        Simva.getGroup(simlet_id, groupid, sessionid, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getGroupType(),
                `/simlets/${simlet_id}/groups/${groupid}`,
                userClientsListManager.getJWT(sessionid)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        })
    });

    // Get the complete info of the specified group from the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid/complete', auth, redirectToLogin, async (req, res, next) => {
        let simlet_id = req.params['simlet_id'];
        let groupid = req.params['groupid'];
        let sessionid = req.session.id;
        try {
            let group = await groupcontroler.getCompleteGroup(simlet_id, groupid, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                xasujs.getGroupType(),
                `/simlets/${simlet_id}/groups/${groupid}`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(group);
        } catch(error) {
            next(error);
        }
    });
    
    // Export the specified group from the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid/export', auth, redirectToLogin, async (req, res, next) => {
        let simlet_id = req.params['simlet_id'];
        let groupid = req.params['groupid'];
        let complete = req.query.complete === 'true';
        let sessionid = req.session.id;
        try {
            let group = await groupcontroler.exportGroup(simlet_id, groupid, complete, sessionid);
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_SHARED,
                xasujs.getGroupType(),
                `/simlets/${simlet_id}/groups/${groupid}`,
                userClientsListManager.getJWT(sessionid)
            )).withResultExtensions(getCleanQuery(req)).send();
            res.status(200).send(group);
        } catch(error) {
            next(error);
        }
    });
    
    // Update the specified group from the specified SIMLET
    router.patch('/simlets/:simlet_id/groups/:groupid', auth, redirectToLogin, async (req, res, next) => {
        Simva.updateGroup(req.params['simlet_id'], req.params['groupid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params["simlet_id"]}/groups/${req.params["groupid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the specified group from the specified SIMLET
    router.delete('/simlets/:simlet_id/groups/:groupid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteGroup(req.params['simlet_id'], req.params['groupid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params["simlet_id"]}/groups/${req.params["groupid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    // TODO: Document / remove?
    router.delete('/studies/:studyid/groups/:groupid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteStudyGroup(req.params["studyid"], req.params["groupid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params["studyid"]}/groups/${req.params["groupid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });


    // --- ALLOCATOR ---

    // Get all the existing allocator types
    router.get('/allocatortypes', auth, redirectToLogin, async (req, res, next) => {
        Simva.getAllocatorTypes(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/allocatortypes`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                logger.info("Allocator types before i18n processing:", result);
                res.status(200).send(result);
            }
        });
    });

    // Get the allocator for the specified SIMLET
    router.get('/studies/:studyid/allocator', auth, redirectToLogin, async (req, res, next) => {
        Simva.getAllocator(req.params["studyid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/allocator`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Remove?
    // Update the allocator for the specified SIMLET
    router.patch('/studies/:studyid/allocator', auth, redirectToLogin, async (req, res, next) => {
        Simva.updateAllocator(req.params["studyid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/allocator`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Allocate the specified participant of the specified group to the specified session of the specified SIMLET
    router.post('/studies/:studyid/groups/:groupid/allocate/:testid', auth, redirectToLogin, async (req, res, next) => {
        Simva.allocateToSession(req.params["studyid"], req.params["groupid"], req.params["testid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/groups/${req.params["groupid"]}/allocate/${req.params["testid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).json(result ?? {});
            }
        });
    });
    
    // Allocate the specified participant of the specified group to a random session of the specified SIMLET
    router.post('/studies/:studyid/groups/:groupid/allocate/random', auth, redirectToLogin, async (req, res, next) => {
        Simva.allocateRandomly(req.params["studyid"], req.params["groupid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/groups/${req.params["groupid"]}/allocate/random`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).json(result ?? {});
            }
        });
    });
    
    
    // --- PARTICIPANTS ---

    // Get all the participants of the specified SIMLET
    router.get('/studies/:studyid/participants', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletParticipants(req.params["studyid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/participants`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Get the amount of participants in each group of the specified SIMLET
    router.get('/simlets/:simlet_id/groups/participants/count', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletGroupsParticipantsCount(req.params['simlet_id'], getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    // Get all the participants in the specified session of the specified SIMLET
    router.get('/studies/:studyid/tests/:testid/participants', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSessionParticipants(req.params["studyid"], req.params["testid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/participants`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Get all the participants in the specified group of the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid/participants', auth, redirectToLogin, async (req, res, next) => {
        Simva.getGroupParticipants(req.params['simlet_id'], req.params['groupid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/simlets/${req.params['simlet_id']}/sessions/${req.params['groupid']}/participants`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the amount of participants in the specified group of the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid/participants/count', auth, redirectToLogin, async (req, res, next) => {
        Simva.getGroupParticipantsCount(req.params['simlet_id'], req.params['groupid'], getCleanQuery(req), req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Add a participant to the specified group of the specified SIMLET
    router.post('/simlets/:simletid/groups/:groupid/participants/:participantid', auth, redirectToLogin, async (req, res, next) => {
        let simletid = req.params['simletid'];
        let groupid = req.params['groupid'];
        let participantid = req.params['participantid'];
        Simva.addGroupParticipant(simletid, groupid, participantid, req.session.id, async (error, result) => {
            if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                        xasujs.getGroupType(),
                        `/simlets/${simletid}/groups/${groupid}/participants/${participantid}`,
                        userClientsListManager.getJWT(req.session.id)
                    )).withResultExtensions(req.body).send();
                    res.status(200).send(result);
                }
            });
    });
    
    // Delete the specified participant from the specified group of the specified SIMLET
    router.delete('/simlets/:simlet_id/groups/:groupid/participants/:participantid', auth, redirectToLogin, async (req, res, next) => {
        let simlet_id = req.params['simlet_id'];
        let groupid = req.params['groupid'];
        let participantid = req.params['participantid'];
        let removeKeycloak = req.query.keycloakDelete === 'true';
        Simva.deleteGroupParticipant(simlet_id, groupid, participantid, removeKeycloak, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getGroupType(),
                    `/simlets/${simlet_id}/groups/${groupid}/participants/${participantid}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });
    

    // --- USERS ---

    // Get all users matching the query search parameters
    router.get('/users', auth, redirectToLogin, async (req, res, next) => {
        const query = getCleanQuery(req);
        // Get user by exact username
        if (query.username) {
            Simva.getUser(query.username, req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                        xasujs.getUserType(),
                        `/users/${query.username}`,
                        userClientsListManager.getJWT(req.session.id)
                    )).send();
                    res.status(200).send(result);
                }
            });
        } else if (query.username_like) {
            Simva.getUsers(query, req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                        xasujs.getUserType(),
                        `/users?username_like=${query.username_like}`,
                        userClientsListManager.getJWT(req.session.id)
                    )).send();
                    res.status(200).send(result);
                }
            });
        } 
        // Get users by matching (either partially or completely) username
        else {
            Simva.getUsers(query, req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    res.status(200).send(result);
                }
            });
        }
    });

    // Get the user data of the current user
    router.get('/users/me', auth, redirectToLogin, async (req, res, next) => {
        Simva.getCurrentUser(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                let name={username : result.username, user_id : result.user_id};
                if(result.isToken) {
                    name={token : result.token, user_id : result.user_id};
                }
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getUserType(),
                    `/users/me`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(name);
            }
        });
    });

    // Add participants to the specified group
    router.post('/simlets/:simletid/groups/:groupid/users', auth, redirectToLogin, async (req, res, next) => {
        let simletid = req.params['simletid'];
        let groupid = req.params['groupid'];
        // Generate batch of tokens, register them, and add them to the group 
        if(req.body.algorithm && req.body.length && req.body.batchLength) {    
            let users=[];
            let params = {
                algorithm: req.body.algorithm,
                length : req.body.length,
                groupid: groupid,
                checkIfExists: req.body.checkIfExists || false,
            }
            let batchLength=req.body.batchLength;
            while (users.length < batchLength) {
                // Fire off remaining promises in parallel
                const remaining = batchLength - users.length;
                const promises = Array.from({ length: remaining }, () => groupcontroler.generateStudentUserWithRetry(simletid, params, req.session.id, 5));
                logger.info("Test");
                try {
                    const results = await Promise.all(promises);
                    logger.info(results);
                    users.push(...results.map(student => student.username));
                    logger.info(users.length);
                    logger.info(users);
                } catch (err) {
                    logger.error("Error generating some users:", err);
                    // continue loop → it will retry failed ones
                }
            }
            (await xasujs.trace(
                xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                xasujs.getUserType(),
                `/users`,
                userClientsListManager.getJWT(req.session.id)
            )).withResultExtensions(req.body).send();

            res.status(200).send(users);
        } 
        // Register a user with custom username, email, password and role, and add it to the group 
        else {
            Simva.register(simletid, groupid, req.body.username, req.body.email, req.body.password, req.body.role, req.session.id, async (error, result) => {
                if(error) {
                    next(error.response?.data || error);
                } else {
                    (await xasujs.trace(
                        xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                        xasujs.getUserType(),
                        `/users/${result.username}`,
                        userClientsListManager.getJWT(req.session.id)
                    )).withResultExtensions(req.body).send();
                    res.status(200).send(result);
                }
            });
        }
    });
    
    // TODO: Document / remove?
    router.post('/users/link', auth, redirectToLogin, async (req, res, next) => {
        Simva.linkUserAccount(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getUserType(),
                    `/users/${result.username}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Document / remove?
    router.post('/users/events', auth, redirectToLogin, async (req, res, next) => {
        Simva.processUserEvents(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getUserType(),
                    `/users/events`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // TODO: Document / remove?
    router.patch('/users/:username', auth, redirectToLogin, async (req, res, next) => {
        Simva.setRole(req.params.username, req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getUserType(),
                    `/users/${req.params.username}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    /**
     * Check if current user is LimeSurvey admin
     * @param {Request} req - HTTP request object
     * @param {Response} res - HTTP response object
     * @param {function} next - Next middleware function
     */
    router.get('/limesurvey/isAdmin', auth, redirectToLogin, async (req, res, next) => {
        Simva.islimesurveyadmin(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });
    
    
    // --- PERMISSIONS ---

    // Get the permissions info of all the supervisors of the specified SIMLET
    router.get('/studies/:studyid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletPermissions(req.params["studyid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                res.status(200).send(result);
            }
        });
    });

    // Add supervisor permissions for the specified user in the specified SIMLET
    router.post('/studies/:studyid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.createSimletPermissions(req.params["studyid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/permissions`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });
    
    // Get the supervisor permissions info for the specified user in the specified SIMLET 
    router.get('/studies/:studyid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSimletPermissionsForUser(req.params["studyid"], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Update the supervisor permissions info for the specified user in the specified SIMLET 
    router.patch('/studies/:studyid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.patchSimletPermissionsForUser(req.params["studyid"], req.params['userid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the supervisor permissions info for the specified user in the specified SIMLET 
    router.delete('/studies/:studyid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteSimletPermissionsForUser(req.params["studyid"], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    
    // Get the permissions info of all the coordinators of the specified session of the specified SIMLET
    router.get('/studies/:studyid/tests/:testid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSessionPermissions(req.params["studyid"], req.params["testid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/permissions`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Add coordinator permissions for the specified user in the specified session of the specified SIMLET
    router.post('/studies/:studyid/tests/:testid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.createSessionPermissions(req.params["studyid"], req.params["testid"], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/permissions`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the coordinator permissions info for the specified user in the specified session of the specified SIMLET 
    router.get('/studies/:studyid/tests/:testid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.getSessionPermissionsForUser(req.params["studyid"], req.params["testid"], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Update the coordinator permissions info for the specified user in the specified session of the specified SIMLET 
    router.patch('/studies/:studyid/tests/:testid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.patchSessionPermissionsForUser(req.params["studyid"], req.params["testid"], req.params['userid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the coordinator permissions info for the specified user in the specified session of the specified SIMLET 
    router.delete('/studies/:studyid/tests/:testid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteSessionPermissionsForUser(req.params["studyid"], req.params["testid"], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getUserType(),
                    `/simlets/${req.params["studyid"]}/sessions/${req.params["testid"]}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });
    

    // Get the permissions info of all the coordinators of the specified group of the specified SIMLET
    router.get('/simlets/:simlet_id/groups/:groupid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.getGroupPermissions(req.params['simlet_id'], req.params['groupid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params['simlet_id']}/groups/${req.params['groupid']}/permissions`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Add coordinator permissions for the specified user in the specified group of the specified SIMLET
    router.post('/simlets/:simlet_id/groups/:groupid/permissions', auth, redirectToLogin, async (req, res, next) => {
        Simva.createGroupPermissions(req.params['simlet_id'], req.params['groupid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params['simlet_id']}/groups/${req.params['groupid']}/permissions`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Get the coordinator permissions info for the specified user in the specified group of the specified SIMLET 
    router.get('/simlets/:simlet_id/groups/:groupid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.getGroupPermissionsForUser(req.params['simlet_id'], req.params['groupid'], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params['simlet_id']}/groups/${req.params['groupid']}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    // Update the coordinator permissions info for the specified user in the specified group of the specified SIMLET 
    router.patch('/simlets/:simlet_id/groups/:groupid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.patchGroupPermissionsForUser(req.params['simlet_id'], req.params['groupid'], req.params['userid'], req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_UPDATED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params['simlet_id']}/groups/${req.params['groupid']}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    // Delete the coordinator permissions info for the specified user in the specified group of the specified SIMLET 
    router.delete('/simlets/:simlet_id/groups/:groupid/permissions/:userid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteGroupPermissionsForUser(req.params['simlet_id'], req.params['groupid'], req.params['userid'], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getGroupType(),
                    `/simlets/${req.params['simlet_id']}/groups/${req.params['groupid']}/permissions/${req.params['userid']}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });


    // TODO: Document + classify / remove?

    // Add to task list
    router.get('/tasklist', auth, redirectToLogin, async (req, res, next) => {
        Simva.addToTaskList(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/tasklist`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    /**
     * Get MinIO data URL for activity
     * @param {Request} req - HTTP request object
     * @param {Response} res - HTTP response object
     * @param {function} next - Next middleware function
     */
    router.get('/activities/:activityid/presignedurl', auth, redirectToLogin, async (req, res, next) => {
        Simva.getMinioDataUrl(req.params["activityid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getActivityType(),
                    `${xasujs.getStandaloneActivityUrl(req.params["activityid"])}/presignedurl`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    
    // TODO: Document
    // LTI

    router.get('/lti/tools', auth, redirectToLogin, async (req, res, next) => {
        Simva.getLtiTools(req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/lti/tools`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    router.post('/lti/tools', auth, redirectToLogin, async (req, res, next) => {
        Simva.addLtiTool(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getSimletType(),
                    `/lti/tools`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    router.delete('/lti/tools/:toolid', auth, redirectToLogin, async (req, res, next) => {
        Simva.deleteLtiTool(req.params["toolid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getSimletType(),
                    `/lti/tools/${req.params["toolid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });

    router.get('/lti/platforms', auth, redirectToLogin, async (req, res, next) => {
        let studyid = null;
        if(req.query.searchString) {
            studyid = JSON.parse(req.query.searchString).studyId;
        }
        Simva.getLtiPlatforms(studyid, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_ACCESSED,
                    xasujs.getSimletType(),
                    `/lti/platforms`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(getCleanQuery(req)).send();
                res.status(200).send(result);
            }
        });
    });

    router.post('/lti/platforms', auth, redirectToLogin, async (req, res, next) => {
        Simva.addLtiPlatform(req.body, req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_CREATED,
                    xasujs.getSimletType(),
                    `/lti/platforms`,
                    userClientsListManager.getJWT(req.session.id)
                )).withResultExtensions(req.body).send();
                res.status(200).send(result);
            }
        });
    });

    router.delete('/lti/platforms/:platformid', auth, redirectToLogin, async (req, res, next) => {
        Simva.removePlatform(req.params["platformid"], req.session.id, async (error, result) => {
            if(error) {
                next(error.response?.data || error);
            } else {
                (await xasujs.trace(
                    xasujs.tracker().ALL.VERBS.ACTIVITYSTREAMSVOCABULARYPROFILE_DELETED,
                    xasujs.getSimletType(),
                    `/lti/platforms/${req.params["platformid"]}`,
                    userClientsListManager.getJWT(req.session.id)
                )).send();
                res.status(200).send(result);
            }
        });
    });


    return router;
}