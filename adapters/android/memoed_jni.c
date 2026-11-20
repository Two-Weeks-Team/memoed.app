#include <jni.h>
#include <stdlib.h>
#include "../native/memoed.h"
static void fail(JNIEnv *env, const char *type, const char *message) {
    jclass c=(*env)->FindClass(env,type);
    if(c) { (*env)->ThrowNew(env,c,message); (*env)->DeleteLocalRef(env,c); }
}
static void release(uint8_t *buffer, size_t len) {
    /* Inputs can hold decrypted originals. Bionic has no explicit_bzero below API 28. */
    if(!buffer) return;
    volatile uint8_t *wipe=buffer;
    for(size_t i=0;i<len;i++) wipe[i]=0;
    free(buffer);
}
static uint8_t *copy_array(JNIEnv *env, jbyteArray array, jsize len) {
    /* Copy only for this call. Never hold a Java critical array across Rust allocation. */
    uint8_t *bytes=(uint8_t*)malloc(len ? (size_t)len : 1);
    if(!bytes) { fail(env,"java/lang/OutOfMemoryError","input allocation");return NULL; }
    (*env)->GetByteArrayRegion(env,array,0,len,(jbyte*)bytes);
    if((*env)->ExceptionCheck(env)) {release(bytes,len ? (size_t)len : 1);return NULL;}
    return bytes;
}
static memoed_result_v1 call_core(const uint8_t *input, size_t len, const uint8_t *original,
                                  size_t original_len, uint8_t *output, size_t capacity) {
    if(original) return memoed_process_original_v1(input,len,original,original_len,output,capacity);
    return memoed_process_v1(input,len,output,capacity);
}
static jbyteArray process_arrays(JNIEnv *env, jbyteArray input, jbyteArray original) {
    if(!input) { fail(env,"java/lang/IllegalArgumentException","null input");return NULL; }
    jsize len=(*env)->GetArrayLength(env,input);
    jsize original_len=original ? (*env)->GetArrayLength(env,original) : 0;
    if((size_t)len>MEMOED_MAX_INPUT_BYTES || (size_t)original_len>MEMOED_MAX_INPUT_BYTES) {
        fail(env,"java/lang/IllegalArgumentException","input_too_large");return NULL;
    }
    uint8_t *bytes=copy_array(env,input,len);
    if(!bytes) return NULL;
    uint8_t *raw=original ? copy_array(env,original,original_len) : NULL;
    if(original && !raw) {release(bytes,(size_t)len);return NULL;}
    memoed_result_v1 required=call_core(bytes,(size_t)len,raw,(size_t)original_len,NULL,0);
    if(required.status!=3 || !required.len || required.len>MEMOED_MAX_OUTPUT_BYTES) {
        release(raw,(size_t)original_len);release(bytes,(size_t)len);fail(env,"java/lang/IllegalStateException","native sizing failure");return NULL;
    }
    uint8_t *output=(uint8_t*)malloc(required.len);
    if(!output) { release(raw,(size_t)original_len);release(bytes,(size_t)len);fail(env,"java/lang/OutOfMemoryError","output allocation");return NULL; }
    memoed_result_v1 result=call_core(bytes,(size_t)len,raw,(size_t)original_len,output,required.len);
    release(raw,(size_t)original_len);
    release(bytes,(size_t)len);
    if(result.status!=0 || result.len>required.len) {release(output,required.len);fail(env,"java/lang/IllegalStateException","native call failure");return NULL;}
    jbyteArray answer=(*env)->NewByteArray(env,(jsize)result.len);
    if(answer) (*env)->SetByteArrayRegion(env,answer,0,(jsize)result.len,(const jbyte*)output);
    release(output,required.len);return answer;
}
JNIEXPORT jbyteArray JNICALL Java_example_memoed_MemoedCore_process(JNIEnv *env,jclass cls,jbyteArray input) {
    (void)cls;
    return process_arrays(env,input,NULL);
}
JNIEXPORT jbyteArray JNICALL Java_example_memoed_MemoedCore_processOriginal(JNIEnv *env,jclass cls,jbyteArray input,jbyteArray original) {
    (void)cls;
    if(!original) { fail(env,"java/lang/IllegalArgumentException","null original");return NULL; }
    return process_arrays(env,input,original);
}
