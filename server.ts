import express, { Request, Response } from "express";
import { Client } from "@elastic/elasticsearch";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json());

const ELASTIC_NODE = process.env.ELASTIC_NODE ?? "http://localhost:9200";
const INDEX = process.env.INDEX_NAME ?? "movies";
const PORT = Number(process.env.PORT ?? 3000);

const client = new Client({ node: ELASTIC_NODE });

/** Shape of the documents we store in Elasticsearch */
interface MovieDoc {
    title: string;
    year?: number;
    genres?: string[]; // mapped as keyword[]
    rating?: number;
}

/** Ensure index exists (idempotent create) */
async function ensureIndex(): Promise<void> {
    try {
        await client.indices.create(
            {
                index: INDEX,
                settings: { number_of_shards: 1, number_of_replicas: 0 },
                mappings: {
                    properties: {
                        // text + keyword subfield
                        title: {
                            type: "text",
                            fields: { keyword: { type: "keyword", ignore_above: 256 } },
                        },
                        year: { type: "integer" },
                        genres: { type: "keyword" },
                        rating: { type: "float" },
                    },
                },
            },
            // Ignore 400 "resource_already_exists_exception"
            { ignore: [400] }
        );
        console.log(`Index "${INDEX}" is ready.`);
    } catch (err) {
        console.error("Failed to create index:", err);
        throw err;
    }
}

/** Health check */
app.get("/health", async (_req: Request, res: Response) => {
    try {
        const info = await client.info();
        res.json({
            status: "ok",
            name: (info as any).name,
            cluster: (info as any).cluster_name,
            version: (info as any).version?.number,
    });
    } catch (e: any) {
        res.status(500).json({ status: "error", message: e.message });
    }
});

/** Index a single document */
app.post("/index", async (req: Request, res: Response) => {
    try {
        const { id, ...document } = req.body as Partial<MovieDoc> & { id?: string };

        if (!document?.title || typeof document.title !== "string") {
            return res.status(400).json({ error: "title is required (string)" });
        }

        const resp = await client.index<MovieDoc>({
            index: INDEX,
            id,
            document: document as MovieDoc,
            refresh: "wait_for", // make searchable right away for demo
        });

        res.json({ result: resp.result, _id: (resp as any)._id });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

/** Search with exact-first + fuzzy-fallback and optional genre filter */
app.get("/search", async (req: Request, res: Response) => {
    try {
        const q = String(req.query.q ?? "").trim();
        const genre = req.query.genre ? String(req.query.genre) : undefined;

        const should: any[] = [];
        if (q) {
            // Exact(ish) clause – higher boost
            should.push({
                match: {
                    title: {
                        query: q,
                        operator: "and",
                        boost: 3,
                    },
                },
            });

            // Fuzzy fallback – lower boost
            const useFuzzy = q.length >= 3;
            if (useFuzzy) {
                should.push({
                    match: {
                        title: {
                            query: q,
                            fuzziness: "AUTO",
                            fuzzy_transpositions: true,
                            prefix_length: 1,
                            max_expansions: 50,
                            boost: 1,
                        },
                    },
                });
            }
        }

        const filters: any[] = [];
        if (genre) {
            // exact match on keyword field
            filters.push({ term: { genres: genre } });
        }

        const query = q
            ? { bool: { should, minimum_should_match: 1, filter: filters } }
            : { bool: { must: { match_all: {} }, filter: filters } };

        const resp = await client.search<MovieDoc>({
            index: INDEX,
            query,
            sort: [
                { _score: { order: "desc" } },
                { rating: { order: "desc" } }
            ],
            track_scores: true,
            _source: ["title", "year", "rating", "genres"],
        });

        const results = resp.hits.hits.map((h) => ({
            id: h._id,
            score: h._score ?? null,
            ...(h._source as MovieDoc),
    }));

        res.json(results);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

/** Aggregations example */
app.get("/aggs/genres", async (_req: Request, res: Response) => {
    try {
        type Aggs = {
            by_genre: { buckets: Array<{ key: string; doc_count: number }> };
            avg_rating: { value: number | null };
        };

        const resp = await client.search<MovieDoc, Aggs>({
            index: INDEX,
            size: 0,
            aggs: {
                by_genre: { terms: { field: "genres" } },
                avg_rating: { avg: { field: "rating" } },
            },
        });

        res.json(resp.aggregations);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

ensureIndex()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`API listening on http://localhost:${PORT}`);
        });
    })
    .catch((err) => {
        console.error("Failed to init:", err);
        process.exit(1);
    });
