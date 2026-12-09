#pragma once
#include <infiniband/verbs.h>
#include <stdbool.h>
#include <stdint.h>
#include <time.h>
#if __has_include(<openssl/evp.h>) && !defined(FABRIC_RDMA_OWN_OPENSSL_DECLARATIONS)
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#else
/*
 * A host can have OpenSSL 3's runtime library without its development package. These are the
 * declarations this file uses, as OpenSSL 3 publishes them, so the helper still builds there.
 */
#include <stddef.h>
typedef struct evp_md_st EVP_MD;
typedef struct evp_cipher_st EVP_CIPHER;
typedef struct evp_cipher_ctx_st EVP_CIPHER_CTX;
typedef struct engine_st ENGINE;
#define EVP_CTRL_GCM_GET_TAG 0x10
const EVP_MD *EVP_sha256(void);
const EVP_CIPHER *EVP_aes_256_gcm(void);
unsigned char *HMAC(const EVP_MD *md, const void *key, int key_len, const unsigned char *data, size_t data_len,
    unsigned char *out, unsigned int *out_len);
EVP_CIPHER_CTX *EVP_CIPHER_CTX_new(void);
void EVP_CIPHER_CTX_free(EVP_CIPHER_CTX *ctx);
int EVP_EncryptInit_ex(EVP_CIPHER_CTX *ctx, const EVP_CIPHER *cipher, ENGINE *engine, const unsigned char *key,
    const unsigned char *iv);
int EVP_EncryptUpdate(EVP_CIPHER_CTX *ctx, unsigned char *out, int *out_len, const unsigned char *in, int in_len);
int EVP_EncryptFinal_ex(EVP_CIPHER_CTX *ctx, unsigned char *out, int *out_len);
int EVP_CIPHER_CTX_ctrl(EVP_CIPHER_CTX *ctx, int type, int arg, void *ptr);
int CRYPTO_memcmp(const void *a, const void *b, size_t len);
void OPENSSL_cleanse(void *ptr, size_t len);
#endif

static inline uint64_t now(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

static inline bool post_receive(struct ibv_qp *qp, void *address, uint32_t length, uint32_t key, uint64_t tag)
{
    struct ibv_sge buffer = { .addr = (uintptr_t)address, .length = length, .lkey = key };
    struct ibv_recv_wr wr = { .wr_id = tag, .sg_list = &buffer, .num_sge = 1 }, *bad;
    return !ibv_post_recv(qp, &wr, &bad);
}

static inline bool post_message(struct ibv_qp *qp, void *address, uint32_t length, uint32_t key, uint64_t tag, bool signaled)
{
    struct ibv_sge buffer = { .addr = (uintptr_t)address, .length = length, .lkey = key };
    struct ibv_send_wr wr = { .wr_id = tag, .sg_list = &buffer, .num_sge = 1, .opcode = IBV_WR_SEND,
        .send_flags = signaled ? IBV_SEND_SIGNALED : 0 }, *bad;
    return !ibv_post_send(qp, &wr, &bad);
}
